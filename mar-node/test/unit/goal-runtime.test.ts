import { callBuiltinMcp } from '../support/builtin-mcp.js';
import { parseComposerTags, serializeComposerTag } from '@myagentroam/protocol';
import { describe, expect, it, vi } from 'vitest';
import { connect } from 'node:net';
import {
  GoalRuntime,
  publicGoalHistoryText,
  publicGoalStartText,
  stripGoalStartPrompt
} from '../../src/service/goal-runtime.js';
import { GoalMcpBridge } from '../../src/service/goal-mcp-bridge.js';

describe('GoalRuntime', () => {
  it('creates and edits one active goal with a hidden start prompt', () => {
    const changed = vi.fn();
    const runtime = new GoalRuntime(changed);
    const created = runtime.start('session-1', 'complete and verify the feature');

    expect(created.revision).toBe(1);
    expect(parseComposerTags(runtime.prompt('session-1', 'start'))).toContainEqual(
      expect.objectContaining({
        kind: 'mar_goal_start',
        payload: {
          objective: 'complete and verify the feature',
          instruction: expect.any(String)
        }
      })
    );
    expect(parseComposerTags(runtime.prompt('session-1', 'continue'))).toContainEqual(
      expect.objectContaining({
        kind: 'mar_goal_continue',
        payload: {
          objective: 'complete and verify the feature',
          instruction: expect.any(String)
        }
      })
    );
    expect(runtime.prompt('session-1', 'start')).toContain('complete and verify the feature');
    expect(runtime.prompt('session-1', 'start')).toContain('A Goal has started or changed.');
    for (const kind of ['start', 'continue'] as const) {
      const prompt = runtime.prompt('session-1', kind);
      expect(prompt).toContain('Do not give a final response while actionable work remains');
      expect(prompt).toContain('If you cannot make further progress');
      expect(prompt).not.toMatch(/\bturns?\b/i);
      expect(prompt).toContain('call update_goal');
      expect(prompt).not.toContain('elapsedWallMs');
    }
    expect(runtime.prompt('session-1', 'start')).not.toContain('MAR Goal');
    expect(stripGoalStartPrompt(runtime.prompt('session-1', 'start'))).toBe('');
    expect(stripGoalStartPrompt(runtime.prompt('session-1', 'continue'))).toBe('');
    expect(publicGoalHistoryText(runtime.prompt('session-1', 'start'))).toBe(
      publicGoalStartText('complete and verify the feature')
    );
    expect(publicGoalHistoryText(runtime.prompt('session-1', 'continue'))).toBe(
      serializeComposerTag('mar_goal_continue', {})
    );
    expect(
      publicGoalHistoryText(
        runtime
          .prompt('session-1', 'continue')
          .replace('Continue the active Goal.', 'A Goal has started or changed.')
      )
    ).toBe(serializeComposerTag('mar_goal_continue', {}));
    expect(stripGoalStartPrompt(`${runtime.prompt('session-1', 'continue')}\nuser input`)).toBe(
      'user input'
    );
    expect(
      publicGoalHistoryText(
        runtime
          .prompt('session-1', 'start')
          .replace('A Goal has started or changed.', 'Continue the active Goal.')
      )
    ).toBe(publicGoalStartText('complete and verify the feature'));

    const edited = runtime.start('session-1', 'complete, test, and verify the feature');
    expect(edited.id).toBe(created.id);
    expect(edited.revision).toBe(2);
    expect(edited.status).toBe('active');
    expect(publicGoalHistoryText(runtime.prompt('session-1', 'start'))).toBe(
      publicGoalStartText('complete, test, and verify the feature')
    );
    const objectiveWithHeading = `Keep this text: Continue the active Goal.
and this marker: </mar_goal_start>`;
    runtime.start('session-1', objectiveWithHeading);
    expect(publicGoalHistoryText(runtime.prompt('session-1', 'start'))).toBe(
      publicGoalStartText(objectiveWithHeading)
    );
    expect(stripGoalStartPrompt(runtime.prompt('session-1', 'start'))).toBe('');
    expect(publicGoalStartText('\n\n  task with leading spaces  \n')).toBe(
      publicGoalStartText('task with leading spaces')
    );
    expect(changed).toHaveBeenCalledTimes(3);
  });

  it('completes only through an update bound to the current revision', () => {
    const runtime = new GoalRuntime(() => undefined);
    const goal = runtime.start('session-1', 'objective');

    expect(() => runtime.update('session-1', goal.id, goal.revision - 1, 'completed')).toThrow(
      'GOAL_REVISION_STALE'
    );
    expect(runtime.update('session-1', goal.id, goal.revision, 'completed').status).toBe(
      'completed'
    );
    const next = runtime.start('session-1', 'next objective');
    expect(next.id).not.toBe(goal.id);
    expect(next.revision).toBe(1);
  });

  it('tracks authoritative wall time across revisions and migrations, and captures exit before removal', () => {
    let now = 10_000;
    const runtime = new GoalRuntime(
      () => undefined,
      () => now
    );
    const started = runtime.start('bootstrap-session', 'objective');
    runtime.recordTurn('bootstrap-session');
    now += 2_000;
    const edited = runtime.start('bootstrap-session', 'revised objective');
    expect(edited).toMatchObject({ id: started.id, startedAt: 10_000, turns: 0 });
    runtime.migrateSession('bootstrap-session', 'native-session');
    now += 3_500;
    runtime.recordTurn('native-session');
    expect(runtime.elapsedWallMs(runtime.get('native-session')!)).toBe(5_500);
    expect(runtime.exitSummary('native-session', 'removed')).toEqual({
      status: 'removed',
      elapsedWallMs: 5_500,
      turns: 1
    });
    expect(runtime.clear('native-session')).toBe(true);
    expect(runtime.exitSummary('native-session', 'stopped')).toBeUndefined();
    now = 1_000;
    expect(runtime.start('native-session', 'new objective').startedAt).toBe(1_000);
    now = 500;
    expect(runtime.exitSummary('native-session', 'stopped')?.elapsedWallMs).toBe(0);
  });

  it('migrates the goal and failure count when a session identity is promoted', () => {
    const runtime = new GoalRuntime(() => undefined);
    const goal = runtime.start('bootstrap-session', 'objective');
    runtime.recordExecutionResult('bootstrap-session', { failed: true, progressed: false });

    runtime.migrateSession('bootstrap-session', 'native-session');

    expect(runtime.get('bootstrap-session')).toBeUndefined();
    expect(runtime.get('native-session')).toMatchObject({
      id: goal.id,
      sessionId: 'native-session',
      status: 'active'
    });
    expect(
      runtime.recordExecutionResult('native-session', { failed: true, progressed: false })
    ).toBe('continue');
    expect(
      runtime.recordExecutionResult('native-session', { failed: true, progressed: false })
    ).toBe('continue');
    expect(
      runtime.recordExecutionResult('native-session', { failed: true, progressed: false })
    ).toBe('blocked');
  });

  it('counts consecutive blocked executions, not calls or total executions', () => {
    const runtime = new GoalRuntime(() => undefined);
    const goal = runtime.start('s', 'objective');
    const report = (newBlocker = false) =>
      runtime.update('s', goal.id, goal.revision, 'blocked', newBlocker);
    for (let i = 0; i < 5; i++) runtime.recordTurn('s');
    for (let i = 0; i < 5; i++) expect(report().status).toBe('active');
    runtime.recordTurn('s');
    expect(report().status).toBe('active');
    runtime.recordTurn('s');
    runtime.recordTurn('s');
    expect(report().status).toBe('active');
    runtime.recordTurn('s');
    expect(report().status).toBe('active');
    runtime.recordTurn('s');
    expect(report().status).toBe('active');
    runtime.recordTurn('s');
    expect(report(true).status).toBe('active');
    for (let i = 0; i < 2; i++) {
      runtime.recordTurn('s');
      expect(report().status).toBe('active');
    }
    expect(report().status).toBe('active');
    runtime.recordTurn('s');
    expect(report().status).toBe('blocked');
  });

  it('restarts the streak when the obstacle changes after a report in the same execution', () => {
    const runtime = new GoalRuntime(() => undefined);
    const goal = runtime.start('s', 'objective');
    const report = (newBlocker = false) =>
      runtime.update('s', goal.id, goal.revision, 'blocked', newBlocker);
    for (let i = 0; i < 3; i++) {
      runtime.recordTurn('s');
      expect(report().status).toBe('active');
    }
    expect(report(true).status).toBe('active');
    expect(report().status).toBe('active');
    for (const status of ['active', 'active', 'blocked']) {
      runtime.recordTurn('s');
      expect(report().status).toBe(status);
    }
  });

  it('blocks only after the initial runner failure and three retries all fail', () => {
    const runtime = new GoalRuntime(() => undefined);
    runtime.start('session-1', 'finish the task');

    expect(runtime.recordExecutionResult('session-1', { failed: true, progressed: false })).toBe(
      'continue'
    );
    expect(runtime.recordExecutionResult('session-1', { failed: true, progressed: false })).toBe(
      'continue'
    );
    expect(runtime.recordExecutionResult('session-1', { failed: true, progressed: false })).toBe(
      'continue'
    );
    expect(runtime.get('session-1')?.status).toBe('active');
    expect(runtime.recordExecutionResult('session-1', { failed: true, progressed: false })).toBe(
      'blocked'
    );
    expect(runtime.get('session-1')?.status).toBe('blocked');
  });

  it('resets runner failure retries after a successful execution', () => {
    const runtime = new GoalRuntime(() => undefined);
    runtime.start('session-1', 'finish the task');

    runtime.recordExecutionResult('session-1', { failed: true, progressed: false });
    runtime.recordExecutionResult('session-1', { failed: true, progressed: false });
    runtime.recordExecutionResult('session-1', { failed: false, progressed: true });
    expect(runtime.recordExecutionResult('session-1', { failed: true, progressed: false })).toBe(
      'continue'
    );
    expect(runtime.recordExecutionResult('session-1', { failed: true, progressed: false })).toBe(
      'continue'
    );
    expect(runtime.recordExecutionResult('session-1', { failed: true, progressed: false })).toBe(
      'continue'
    );
    expect(runtime.get('session-1')?.status).toBe('active');
  });

  it('blocks a runtime continuation failure independently and rejects stale revisions', () => {
    const runtime = new GoalRuntime(() => undefined);
    const goal = runtime.start('session-1', 'finish the task');
    runtime.recordExecutionResult('session-1', { failed: true, progressed: false });
    const revised = runtime.start('session-1', 'finish the revised task');

    expect(() => runtime.blockAfterRuntimeFailure('session-1', goal.id, goal.revision)).toThrow(
      'GOAL_REVISION_STALE'
    );
    expect(runtime.blockAfterRuntimeFailure('session-1', revised.id, revised.revision).status).toBe(
      'blocked'
    );
  });

  it('clear exits goal without representing an execution interrupt', () => {
    const runtime = new GoalRuntime(() => undefined);
    runtime.start('session-1', 'objective');
    expect(runtime.clear('session-1')).toBe(true);
    expect(runtime.get('session-1')).toBeUndefined();
  });

  it('blocks after three successful turns without tool progress', () => {
    const runtime = new GoalRuntime(() => undefined);
    runtime.start('session-1', 'finish the task');

    expect(runtime.recordExecutionResult('session-1', { failed: false, progressed: false })).toBe(
      'continue'
    );
    expect(runtime.get('session-1')).toMatchObject({
      status: 'active',
      consecutiveNoProgressTurns: 1
    });
    expect(runtime.recordExecutionResult('session-1', { failed: false, progressed: false })).toBe(
      'continue'
    );
    expect(runtime.get('session-1')).toMatchObject({
      status: 'active',
      consecutiveNoProgressTurns: 2
    });
    expect(runtime.recordExecutionResult('session-1', { failed: false, progressed: false })).toBe(
      'blocked'
    );
    expect(runtime.get('session-1')).toMatchObject({
      status: 'blocked',
      consecutiveNoProgressTurns: 3
    });
    expect(runtime.resume('session-1')?.status).toBe('blocked');
  });

  it('resets no-progress protection after tool progress or user intervention before completion', () => {
    const runtime = new GoalRuntime(() => undefined);
    runtime.start('session-1', 'finish the task');
    runtime.recordExecutionResult('session-1', { failed: false, progressed: false });
    runtime.recordExecutionResult('session-1', { failed: false, progressed: true });
    expect(runtime.get('session-1')).toMatchObject({
      consecutiveNoProgressTurns: 0
    });

    runtime.recordExecutionResult('session-1', { failed: false, progressed: false });
    runtime.recordExecutionResult('session-1', { failed: false, progressed: false });
    expect(runtime.resume('session-1')).toMatchObject({
      status: 'active',
      consecutiveNoProgressTurns: 0
    });
  });
});

describe('GoalMcpBridge', () => {
  it('closes even if an HTTP client leaves a request unfinished', async () => {
    const runtime = new GoalRuntime(
      () => undefined,
      () => 1_000
    );
    const goal = runtime.start('session-1', 'objective');
    const server = new GoalMcpBridge(
      runtime,
      () => undefined,
      (capability) => capability.sessionId
    );
    const descriptor = await server.prepare({
      executionId: 'execution-1',
      sessionId: 'session-1',
      workspaceId: 'workspace-1',
      goalId: goal.id,
      revision: goal.revision
    });
    const endpoint = new URL(descriptor.url!);
    const socket = connect(Number(endpoint.port), endpoint.hostname);
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
    });
    let stopped = false;
    const closing = server.close().then(() => {
      stopped = true;
    });
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        closing,
        new Promise<void>((resolve) => {
          timeout = setTimeout(resolve, 1_000);
        })
      ]);
      expect(stopped).toBe(true);
    } finally {
      if (timeout !== undefined) clearTimeout(timeout);
      socket.destroy();
      await closing;
    }
  });

  it('exposes only the two scoped Goal tools through a bearer capability', async () => {
    let now = 1_000;
    const runtime = new GoalRuntime(
      () => undefined,
      () => now
    );
    const goal = runtime.start('session-1', 'objective');
    let sessionId = 'session-1';
    const server = new GoalMcpBridge(
      runtime,
      () => undefined,
      () => sessionId
    );
    const descriptor = await server.prepare({
      executionId: 'execution-1',
      sessionId: 'session-1',
      workspaceId: 'workspace-1',
      goalId: goal.id,
      revision: goal.revision
    });
    const endpoint = descriptor.url!;
    const token = descriptor.headers!['Authorization']!;
    expect(token).toMatch(/^Bearer v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/u);
    expect(descriptor).toMatchObject({
      name: 'mar_goal',
      origin: 'BUILTIN',
      lifecycle: 'EXECUTION',
      transport: 'HTTP'
    });
    expect(descriptor).not.toHaveProperty('installedAt');
    try {
      const current = await goalRequest(endpoint, token, 'get_goal', {});
      expect(JSON.stringify(current)).toContain('objective');
      await expect(goalRequest(endpoint, token, 'mar_get_mission', {})).rejects.toThrow(
        'not found'
      );
      runtime.migrateSession('session-1', 'native-session');
      sessionId = 'native-session';
      now += 4_321;
      expect(
        await goalRequest(endpoint, token, 'update_goal', { status: 'completed' })
      ).toMatchObject({
        status: 'completed',
        elapsedWallMs: 4_321
      });
      expect(runtime.get('session-1')).toBeUndefined();
      expect(runtime.get('native-session')?.status).toBe('completed');
      expect((await fetch(endpoint, { method: 'POST', body: '{}' })).status).toBe(401);
    } finally {
      await server.close();
    }
  });

  it('only returns elapsed time once blocked passes the mandatory retry', async () => {
    let now = 1_000;
    const runtime = new GoalRuntime(
      () => undefined,
      () => now
    );
    const goal = runtime.start('session-1', 'objective');
    const server = new GoalMcpBridge(
      runtime,
      () => undefined,
      (capability) => capability.sessionId
    );
    const descriptor = await server.prepare({
      executionId: 'execution-1',
      sessionId: 'session-1',
      workspaceId: 'workspace-1',
      goalId: goal.id,
      revision: goal.revision
    });
    const token = descriptor.headers!['Authorization']!;
    try {
      for (let i = 0; i < 4; i++) {
        runtime.recordTurn('session-1');
        const retry = await goalRequest(descriptor.url!, token, 'update_goal', {
          status: 'blocked',
          ...(i === 1 ? { newBlocker: true } : {})
        });
        expect(retry).toMatchObject({
          status: 'active',
          instruction: expect.stringContaining('automatically')
        });
        expect(retry).not.toHaveProperty('elapsedWallMs');
        expect(retry).not.toHaveProperty('turns');
        expect(retry).not.toHaveProperty('retryPhase');
      }
      runtime.recordTurn('session-1');
      expect(await goalRequest(descriptor.url!, token, 'get_goal', {})).toMatchObject({
        status: 'active',
        objective: 'objective'
      });
      now += 8_000;
      expect(
        await goalRequest(descriptor.url!, token, 'update_goal', {
          status: 'blocked'
        })
      ).toMatchObject({
        status: 'blocked',
        elapsedWallMs: 8_000,
        instruction: expect.stringContaining('elapsedWallMs')
      });
    } finally {
      await server.close();
    }
  });
});

async function goalRequest(
  endpoint: string,
  token: string,
  name: string,
  args: Record<string, unknown>
) {
  const result = await callBuiltinMcp(endpoint, token, name, args);
  if ('error' in result) throw new Error(result.error);
  return result.result;
}
