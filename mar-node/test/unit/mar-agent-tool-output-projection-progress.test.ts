import {
  toolEvent,
  toolOutput,
  expectValidConversationItems
} from './support/mar-agent-tool-output-projection-fixture.js';
import { describe, expect, it } from 'vitest';
import { MarAgentConversationNormalizer } from '../../src/runner/mar-agent/conversation-normalizer.js';
import { projectMarAgentHistory } from '../../src/runner/mar-agent/history-projection.js';
import { structuredToolEventData } from '../../../mar-agent/src/tools/output-projection.js';
import type { NodeAgentSession } from '../../src/session/contracts.js';
function outputText(
  item: ReturnType<MarAgentConversationNormalizer['normalize']>[number] | undefined
): string {
  const output = item?.payload.output as { blocks?: Array<{ text: string }> } | undefined;
  return (output?.blocks ?? [])
    .map((block) => block.text)
    .filter(Boolean)
    .join('\n');
}

describe('MAR Agent live tool output projection', () => {
  it.each(['run_code', 'run_code_wait'] as const)(
    'renders %s exec observations without the SDK result wrapper',
    (toolName) => {
      const normalizer = new MarAgentConversationNormalizer();
      const input =
        toolName === 'run_code'
          ? { code: 'observe.result(await tools.run_command({command: "echo hi"}))' }
          : { cellId: 'cell-1' };
      const started = toolEvent({ type: 'tool.started', toolName, callId: 'outer', input });
      normalizer.normalize(started);
      const data = {
        observations: [
          {
            type: 'tool_result',
            id: 'one',
            source: { callId: 'inner', toolName: 'run_command', input: {} },
            outcome: 'completed',
            result: {
              content: '{"stdout":"hello","exitCode":0}',
              data: { stdout: 'hello', stderr: 'warning', exitCode: 2 }
            }
          },
          {
            type: 'tool_result',
            id: 'two',
            source: { callId: 'inner-wait', toolName: 'run_command_wait', input: {} },
            outcome: 'completed',
            result: {
              content: '{"stdout":"done","status":"completed"}',
              data: { stdout: 'done', stderr: '' }
            }
          },
          { type: 'value', id: 'three', format: 'json', value: '{"stdout":"user content"}' }
        ]
      };
      const completed = toolEvent({
        type: 'tool.completed',
        toolName,
        callId: 'outer',
        data,
        summary: JSON.stringify(data)
      });
      const result = normalizer.normalize(completed);
      expect(result[0]?.payload.output).toMatchObject({
        blocks: [
          { channel: 'STDOUT', text: 'hello\ndone' },
          { channel: 'STDERR', text: 'warning' },
          { channel: 'TEXT', text: '{"stdout":"user content"}' }
        ]
      });
      expect(result[0]).toMatchObject({ status: 'COMPLETED', payload: { exitCode: null } });
      expectValidConversationItems(result);
      const history = projectMarAgentHistory(
        { id: 'session-1' } as NodeAgentSession,
        [started, completed].map((event) => ({
          kind: 'event' as const,
          sequence: event.sequence,
          event
        }))
      );
      expect(history.flatMap((turn) => turn.items)[0]?.payload).toMatchObject(result[0]!.payload);
    }
  );
  it('retains stderr across multiple observed commands within the existing block limit', () => {
    const normalizer = new MarAgentConversationNormalizer();
    normalizer.normalize(
      toolEvent({
        type: 'tool.started',
        toolName: 'run_code',
        callId: 'many',
        input: { code: 'run()' }
      })
    );
    const data = structuredToolEventData('run_code', {
      cellId: 'cell',
      status: 'completed',
      observations: Array.from({ length: 6 }, (_, index) => ({
        type: 'tool_result',
        id: `result-${index}`,
        source: { callId: `exec-${index}`, toolName: 'run_command', input: {} },
        outcome: 'completed',
        result: { content: '', data: { stdout: `out-${index}`, stderr: `err-${index}` } }
      }))
    });
    const items = normalizer.normalize(
      toolEvent({ type: 'tool.completed', toolName: 'run_code', callId: 'many', data })
    );
    expect(items[0]?.payload.output).toMatchObject({
      blocks: [
        { channel: 'STDOUT', text: 'out-0\nout-1\nout-2\nout-3\nout-4\nout-5' },
        { channel: 'STDERR', text: 'err-0\nerr-1\nerr-2\nerr-3\nerr-4\nerr-5' }
      ]
    });
    expectValidConversationItems(items);
  });
  it('keeps each wait independent and never rewrites the exec item across turns', () => {
    const normalizer = new MarAgentConversationNormalizer();
    const display = (stdout: string) => ({
      stdout,
      stderr: '',
      stdoutDroppedBytes: 0,
      stderrDroppedBytes: 0
    });
    const all = [
      ...normalizer.normalize(
        toolEvent({
          type: 'tool.started',
          toolName: 'run_command',
          callId: 'start',
          input: { command: 'run' }
        })
      )
    ];
    all.push(
      ...normalizer.normalize(
        toolEvent({
          type: 'tool.completed',
          toolName: 'run_command',
          callId: 'start',
          data: {
            status: 'running',
            processId: 'p1',
            stdout: 'first',
            stderr: '',
            displayOutput: display('first')
          }
        })
      )
    );
    const original = all.at(-1);
    for (const [id, text] of [
      ['p1-call', 'first second'],
      ['p2-call', 'first second third']
    ] as const) {
      const turnId = `turn-${id}`;
      all.push(
        ...normalizer.normalize(
          toolEvent({
            type: 'tool.started',
            toolName: 'run_command_wait',
            callId: id,
            turnId,
            input: { processId: 'p1' }
          })
        )
      );
      const progress = normalizer.normalize(
        toolEvent({
          type: 'tool.output',
          toolName: 'run_command_wait',
          callId: id,
          turnId,
          output: {
            processId: 'p1',
            stdout: text,
            stderr: '',
            truncated: false,
            displayOutput: display(text)
          }
        })
      );
      expect(progress[0]?.payload.toolPresentation).toMatchObject({
        execution: { kind: 'CONTROL' }
      });
      expect(progress[0]?.payload.output).toMatchObject({
        blocks: [
          { channel: 'STDOUT', text },
          { channel: 'STDERR', text: '' }
        ]
      });
      all.push(...progress);
      all.push(
        ...normalizer.normalize(
          toolEvent({
            type: 'tool.completed',
            toolName: 'run_command_wait',
            callId: id,
            turnId,
            data: {
              status: 'running',
              waitOutcome: 'timeout',
              processId: 'p1',
              stdout: text.split(' ').at(-1),
              stderr: '',
              displayOutput: display(text)
            }
          })
        )
      );
    }
    expect(new Set(all.map((item) => item.itemId)).size).toBe(3);
    expect(original?.payload.toolPresentation).toMatchObject({
      execution: { kind: 'SHELL' }
    });
    expect(outputText(original)).toBe('first');
    expect(all.at(-1)?.payload.toolPresentation).toMatchObject({
      kind: 'EXECUTION',
      execution: {
        kind: 'CONTROL'
      }
    });
    expect(outputText(all.at(-1))).toBe('first second third');
    normalizer.normalize(
      toolEvent({
        type: 'tool.started',
        toolName: 'run_command_wait',
        callId: 'fail',
        input: { processId: 'p1' }
      })
    );
    const failed = normalizer.normalize(
      toolEvent({
        type: 'tool.failed',
        toolName: 'run_command_wait',
        callId: 'fail',
        code: 'NOT_FOUND',
        message: 'Wait failed'
      })
    );
    expect(failed[0]?.status).toBe('FAILED');
    expect(failed[0]?.itemId).not.toBe(original?.itemId);
    expect(failed[0]?.payload.toolPresentation).toMatchObject({
      execution: { kind: 'CONTROL', error: { code: 'NOT_FOUND', message: 'Wait failed' } }
    });
    expectValidConversationItems([...all, ...failed]);
  });
  it.each([
    [undefined, 'tool.completed', undefined],
    ['poll', 'tool.completed', undefined],
    ['write', 'tool.completed', undefined],
    ['cancel', 'tool.completed', undefined],
    ['poll', 'tool.failed', 'PROCESS_NOT_FOUND'],
    ['poll', 'tool.failed', 'MAR_AGENT_CANCELLED']
  ])(
    'projects unlinked run_command_wait as a command (%s, %s, %s)',
    (action, terminalType, code) => {
      const normalizer = new MarAgentConversationNormalizer();
      const input = {
        processId: 'untracked-process',
        yieldMs: 1000,
        ...(action ? { action } : {})
      };
      const events = [
        toolEvent({ type: 'tool.started', toolName: 'run_command_wait', callId: 'wait', input }),
        toolEvent({
          type: terminalType,
          toolName: 'run_command_wait',
          callId: 'wait',
          ...(terminalType === 'tool.completed'
            ? {
                summary: 'Command completed.',
                data: {
                  status: 'completed',
                  processId: input.processId,
                  stdout: 'verified',
                  exitCode: 0
                }
              }
            : { code, message: 'Wait failed.' })
        })
      ];
      const items = events.flatMap((event) => normalizer.normalize(event));
      const status =
        terminalType === 'tool.completed'
          ? 'COMPLETED'
          : code === 'MAR_AGENT_CANCELLED'
            ? 'CANCELLED'
            : 'FAILED';
      expect(items).toMatchObject([
        {
          itemId: 'mar-agent-tool:wait',
          kind: 'command_execution',
          status: 'IN_PROGRESS',
          payload: {
            command: '',
            toolPresentation: {
              kind: 'EXECUTION',
              execution: { kind: 'CONTROL', toolName: 'run_command_wait' }
            }
          }
        },
        { itemId: 'mar-agent-tool:wait', kind: 'command_execution', status }
      ]);
      expect(items[1]!.payload.toolPresentation).toMatchObject({ execution: { kind: 'CONTROL' } });
      expect(items[0]!.payload.toolPresentation).toMatchObject({
        execution: { action: action ?? 'poll' }
      });
      if (terminalType === 'tool.completed') expect(outputText(items[1])).toContain('verified');
      else
        expect(items[1]!.payload.toolPresentation).toMatchObject({
          execution: { error: { code } }
        });
      expectValidConversationItems(items);

      const history = projectMarAgentHistory(
        { id: 'session-1' } as NodeAgentSession,
        events.map((event) => ({ kind: 'event' as const, sequence: event.sequence, event }))
      );
      expect(history.flatMap((turn) => turn.items)).toMatchObject([
        { id: 'mar-agent-tool:wait', kind: 'command_execution', status, payload: items[1]!.payload }
      ]);
      expect(history.flatMap((turn) => turn.items)[0]?.payload).toMatchObject({
        toolPresentation: { execution: { kind: 'CONTROL' } }
      });
    }
  );
  it('updates unlinked run_command_wait progress and replaces it with the formal result', () => {
    const normalizer = new MarAgentConversationNormalizer();
    const started = toolEvent({
      type: 'tool.started',
      toolName: 'run_command_wait',
      callId: 'unlinked-wait',
      input: { processId: 'process-1', action: 'poll' }
    });
    normalizer.normalize(started);
    const output = (text: string, processId = 'process-1') =>
      toolOutput('unlinked-wait', text, processId, undefined, 'run_command_wait');
    const first = normalizer.normalize(output('first snapshot'));
    const second = normalizer.normalize(output('latest snapshot'));
    expect(second).toMatchObject([
      {
        itemId: 'mar-agent-tool:unlinked-wait',
        kind: 'command_execution',
        status: 'IN_PROGRESS',
        payload: {
          command: '',
          toolPresentation: {
            kind: 'EXECUTION',
            execution: { kind: 'CONTROL', toolName: 'run_command_wait' }
          },
          output: {
            blocks: [
              { channel: 'STDOUT', text: 'latest snapshot' },
              { channel: 'STDERR', text: '' }
            ]
          }
        }
      }
    ]);
    expect(outputText(second[0])).not.toContain('first snapshot');
    expect(normalizer.normalize(output('wrong process', 'process-2'))).toEqual([]);
    expect(
      normalizer.normalize({ ...output('wrong execution'), executionId: 'execution-2' })
    ).toEqual([]);
    expect(normalizer.normalize({ ...output('wrong turn'), turnId: 'turn-2' })).toEqual([]);
    const completed = toolEvent({
      type: 'tool.completed',
      toolName: 'run_command_wait',
      callId: 'unlinked-wait',
      data: { status: 'completed', processId: 'process-1', stdout: 'formal output', exitCode: 0 }
    });
    const final = normalizer.normalize(completed);
    expect(final).toMatchObject([
      {
        itemId: 'mar-agent-tool:unlinked-wait',
        kind: 'command_execution',
        status: 'COMPLETED',
        payload: { output: { blocks: [{ channel: 'STDOUT', text: 'formal output' }] } }
      }
    ]);
    expect(outputText(final[0])).not.toContain('latest snapshot');
    expect(normalizer.normalize(output('late output'))).toEqual([]);
    expectValidConversationItems([...first, ...second, ...final]);
    const history = projectMarAgentHistory(
      { id: 'session-1' } as NodeAgentSession,
      [started, completed].map((event) => ({
        kind: 'event' as const,
        sequence: event.sequence,
        event
      }))
    );
    expect(history.flatMap((turn) => turn.items)).toMatchObject([
      { id: final[0]!.itemId, status: 'COMPLETED', payload: final[0]!.payload }
    ]);
  });
  it('replaces repeated Direct snapshots and converges to the formal exec result once', () => {
    const normalizer = new MarAgentConversationNormalizer();
    const started = toolEvent({
      type: 'tool.started',
      toolName: 'run_command',
      callId: 'exec-call',
      input: { command: 'printf progress' }
    });

    expect(normalizer.normalize(started)).toMatchObject([
      { itemId: 'mar-agent-tool:exec-call', kind: 'command_execution', status: 'IN_PROGRESS' }
    ]);

    const first = normalizer.normalize(toolOutput('exec-call', 'first snapshot'));
    const second = normalizer.normalize(toolOutput('exec-call', 'final snapshot'));
    expect(outputText(second[0])).toBe('final snapshot');
    expect(outputText(second[0])).not.toContain('first snapshot');
    expect(second[0]?.status).toBe('IN_PROGRESS');
    expectValidConversationItems([...first, ...second]);

    const completed = normalizer.normalize(
      toolEvent({
        type: 'tool.completed',
        toolName: 'run_command',
        callId: 'exec-call',
        data: {
          status: 'completed',
          stdout: 'final snapshot',
          stderr: '',
          exitCode: 0
        }
      })
    );

    expect(completed[0]).toMatchObject({
      itemId: 'mar-agent-tool:exec-call',
      kind: 'command_execution',
      status: 'COMPLETED',
      payload: {
        output: { blocks: [{ channel: 'COMBINED', text: 'final snapshot' }] },
        exitCode: 0
      }
    });
    expect(outputText(completed[0])).not.toContain('final snapshot\nfinal snapshot');
    expect(normalizer.normalize(toolOutput('exec-call', 'late background output'))).toEqual([]);
    expectValidConversationItems(completed);
  });
  it('bounds live previews without carrying their truncation into the formal result', () => {
    const normalizer = new MarAgentConversationNormalizer();
    normalizer.normalize(
      toolEvent({
        type: 'tool.started',
        toolName: 'run_command',
        callId: 'bounded',
        input: { command: 'fixture' }
      })
    );
    const progress = normalizer.normalize(toolOutput('bounded', '🙂'.repeat(10_000)));
    expect(progress[0]?.payload.output).toMatchObject({ truncation: 'HEAD' });
    expect(String(outputText(progress[0])).length).toBeLessThanOrEqual(10_000);
    expect(String(outputText(progress[0]))).not.toContain('�');
    const completed = normalizer.normalize(
      toolEvent({
        type: 'tool.completed',
        toolName: 'run_command',
        callId: 'bounded',
        data: {
          status: 'completed',
          stdout: 'formal result',
          stderr: '',
          exitCode: 0,
          truncated: false
        }
      })
    );
    expect(completed[0]?.payload).toMatchObject({
      output: { blocks: [{ channel: 'COMBINED', text: 'formal result' }] }
    });
    expectValidConversationItems([...progress, ...completed]);
  });
  it('keeps later poll snapshots separate from cached formal output', () => {
    const normalizer = new MarAgentConversationNormalizer();
    const base = normalizer.normalize(
      toolEvent({
        type: 'tool.started',
        toolName: 'run_command',
        callId: 'exec-call',
        input: { command: 'long-running command' }
      })
    );
    normalizer.normalize(
      toolEvent({
        type: 'tool.completed',
        toolName: 'run_command',
        callId: 'exec-call',
        data: { status: 'running', processId: 'process-1', stdout: 'initial output' }
      })
    );

    normalizer.normalize(
      toolEvent({
        type: 'tool.started',
        toolName: 'run_command_wait',
        callId: 'poll-1',
        input: { action: 'poll', processId: 'process-1' }
      })
    );
    const cachedSnapshot = normalizer.normalize(
      toolOutput('poll-1', 'stale cached snapshot', 'process-1', undefined, 'run_command_wait')
    );
    expect(outputText(cachedSnapshot[0])).toContain('stale cached snapshot');
    const cachedResult = normalizer.normalize(
      toolEvent({
        type: 'tool.completed',
        toolName: 'run_command_wait',
        callId: 'poll-1',
        data: {
          status: 'running',
          processId: 'process-1',
          stdout: 'cached formal output',
          stderr: '',
          cached: true
        }
      })
    );
    expect(outputText(cachedResult[0])).toBe('cached formal output');

    normalizer.normalize(
      toolEvent({
        type: 'tool.started',
        toolName: 'run_command_wait',
        callId: 'poll-2',
        input: { action: 'poll', processId: 'process-1' }
      })
    );
    const nextSnapshot = normalizer.normalize(
      toolOutput('poll-2', 'second poll progress', 'process-1', undefined, 'run_command_wait')
    );
    expect(outputText(nextSnapshot[0])).toBe('second poll progress');
    expect(nextSnapshot[0]?.itemId).not.toBe(cachedResult[0]?.itemId);
    const nextResult = normalizer.normalize(
      toolEvent({
        type: 'tool.completed',
        toolName: 'run_command_wait',
        callId: 'poll-2',
        data: {
          status: 'running',
          processId: 'process-1',
          stdout: 'cached formal output\nsecond poll result',
          stderr: '',
          cached: true
        }
      })
    );

    expect(outputText(nextResult[0])).toBe('cached formal output\nsecond poll result');
    expect(outputText(nextResult[0])).not.toContain('second poll progress');
    expect(
      normalizer.normalize(
        toolOutput('poll-2', 'late poll output', 'process-1', undefined, 'run_command_wait')
      )
    ).toEqual([]);
    expectValidConversationItems([
      ...base,
      ...cachedSnapshot,
      ...cachedResult,
      ...nextSnapshot,
      ...nextResult
    ]);
  });
  it('isolates a later-turn poll from output events belonging to a completed call', () => {
    const normalizer = new MarAgentConversationNormalizer();
    normalizer.normalize(
      toolEvent({
        type: 'tool.started',
        toolName: 'run_command',
        callId: 'old-exec',
        input: { command: 'long-running command' }
      })
    );
    normalizer.normalize(
      toolEvent({
        type: 'tool.completed',
        toolName: 'run_command',
        callId: 'old-exec',
        data: { status: 'running', processId: 'process-1', stdout: 'old output' }
      })
    );
    normalizer.normalize(
      toolEvent({
        type: 'tool.started',
        toolName: 'run_command_wait',
        callId: 'new-turn-poll',
        input: { action: 'poll', processId: 'process-1' },
        executionId: 'execution-2',
        turnId: 'turn-2'
      })
    );

    expect(normalizer.normalize(toolOutput('old-exec', 'late old output'))).toEqual([]);
    const current = normalizer.normalize(
      toolEvent({
        type: 'tool.output',
        toolName: 'run_command_wait',
        callId: 'new-turn-poll',
        executionId: 'execution-2',
        turnId: 'turn-2',
        output: {
          processId: 'process-1',
          stdout: 'new turn progress',
          stderr: '',
          truncated: false
        }
      })
    );
    expect(current[0]).toMatchObject({
      itemId: 'mar-agent-tool:new-turn-poll',
      status: 'IN_PROGRESS',
      payload: {
        output: {
          blocks: [
            { channel: 'STDOUT', text: 'new turn progress' },
            { channel: 'STDERR', text: '' }
          ]
        }
      }
    });
    expect(outputText(current[0])).not.toContain('old output');
    expectValidConversationItems(current);
  });
  it('clears Direct progress on failure and ignores output already in flight', () => {
    const normalizer = new MarAgentConversationNormalizer();
    normalizer.normalize(
      toolEvent({
        type: 'tool.started',
        toolName: 'run_command',
        callId: 'failed-exec',
        input: { command: 'long-running command' }
      })
    );
    normalizer.normalize(toolOutput('failed-exec', 'temporary output'));

    const failed = normalizer.normalize(
      toolEvent({
        type: 'tool.failed',
        toolName: 'run_command',
        callId: 'failed-exec',
        code: 'MAR_AGENT_CANCELLED',
        message: 'Command cancelled.'
      })
    );
    expect(failed[0]).toMatchObject({
      itemId: 'mar-agent-tool:failed-exec',
      status: 'FAILED',
      payload: { toolPresentation: { execution: { error: { code: 'MAR_AGENT_CANCELLED' } } } }
    });
    expect(normalizer.normalize(toolOutput('failed-exec', 'late output'))).toEqual([]);
    expectValidConversationItems(failed);
  });
  it('replaces concurrent Code Mode snapshots by internal callId and lets the outer result win', () => {
    const normalizer = new MarAgentConversationNormalizer();
    const outerStart = normalizer.normalize(
      toolEvent({
        type: 'tool.started',
        toolName: 'run_code',
        callId: 'outer-call',
        input: { code: 'await Promise.all([first(), second()]);' }
      })
    );
    for (const callId of ['inner-1', 'inner-2'])
      normalizer.normalize(
        toolEvent({
          type: 'tool.started',
          toolName: 'run_command',
          callId,
          parentCallId: 'outer-call',
          input: { command: callId }
        })
      );

    const first = normalizer.normalize(
      toolOutput('inner-1', 'first snapshot', 'process-1', 'outer-call')
    );
    const second = normalizer.normalize(
      toolOutput('inner-2', 'second snapshot', 'process-2', 'outer-call')
    );
    const replaced = normalizer.normalize(
      toolOutput('inner-1', 'first replacement', 'process-1', 'outer-call')
    );
    expect(outputText(first[0])).toBe('first snapshot');
    expect(outputText(second[0])).toBe('first snapshotsecond snapshot');
    expect(replaced[0]).toMatchObject({
      itemId: 'mar-agent-tool:outer-call',
      kind: 'command_execution',
      status: 'IN_PROGRESS'
    });
    expect(outputText(replaced[0])).toContain('first replacement');
    expect(outputText(replaced[0])).toContain('second snapshot');
    expect(replaced[0]?.payload.toolPresentation).toMatchObject({ execution: { kind: 'CODE' } });
    expect(outputText(replaced[0])).not.toContain('first snapshot');
    expectValidConversationItems([...outerStart, ...replaced]);

    const completed = normalizer.normalize(
      toolEvent({
        type: 'tool.completed',
        toolName: 'run_code',
        callId: 'outer-call',
        summary: 'authoritative outer result'
      })
    );
    expect(completed[0]).toMatchObject({
      itemId: 'mar-agent-tool:outer-call',
      status: 'COMPLETED',
      payload: { outputSummary: 'authoritative outer result' }
    });
    expect(outputText(completed[0])).not.toContain('first replacement');
    expect(
      normalizer.normalize(toolOutput('inner-1', 'late child output', 'process-1', 'outer-call'))
    ).toEqual([]);
    expectValidConversationItems(completed);
  });
  it('routes retained running-cell output to the active same-execution wait card only', () => {
    const normalizer = new MarAgentConversationNormalizer();
    const sourceCallId = 'long-cell-source';
    const sourceStart = normalizer.normalize(
      toolEvent({
        type: 'tool.started',
        toolName: 'run_code',
        callId: sourceCallId,
        input: { code: 'await tools.run_command_wait({ processId, yieldMs: 300000 });' }
      })
    );
    const childCallId = 'long-cell-exec-wait';
    normalizer.normalize(
      toolEvent({
        type: 'tool.started',
        toolName: 'run_command_wait',
        callId: childCallId,
        parentCallId: sourceCallId,
        input: { action: 'poll', processId: 'process-long' }
      })
    );
    const sourceProgress = normalizer.normalize(
      toolOutput(childCallId, 'before yield', 'process-long', sourceCallId, 'run_command_wait')
    );
    const yielded = normalizer.normalize(
      toolEvent({
        type: 'tool.completed',
        toolName: 'run_code',
        callId: sourceCallId,
        summary: 'Cell yielded while still running.',
        data: { cellId: 'cell-long', status: 'running' }
      })
    );
    expect(yielded[0]).toMatchObject({
      itemId: `mar-agent-tool:${sourceCallId}`,
      status: 'COMPLETED'
    });

    const firstWaitStart = normalizer.normalize(
      toolEvent({
        type: 'tool.started',
        toolName: 'run_code_wait',
        callId: 'outer-wait-1',
        input: { cellId: 'cell-long', yieldMs: 30_000 },
        turnId: 'turn-2'
      })
    );
    const firstWaitProgress = normalizer.normalize(
      toolOutput(
        childCallId,
        'first resumed snapshot',
        'process-long',
        sourceCallId,
        'run_command_wait'
      )
    );
    expect(firstWaitProgress[0]).toMatchObject({
      itemId: 'mar-agent-tool:outer-wait-1',
      kind: 'command_execution',
      status: 'IN_PROGRESS'
    });
    expect(outputText(firstWaitProgress[0])).toContain('first resumed snapshot');
    expect(firstWaitProgress[0]?.itemId).not.toBe(`mar-agent-tool:${sourceCallId}`);

    const firstWaitYield = normalizer.normalize(
      toolEvent({
        type: 'tool.completed',
        toolName: 'run_code_wait',
        callId: 'outer-wait-1',
        summary: 'Cell still running.',
        data: { cellId: 'cell-long', status: 'running' },
        turnId: 'turn-2'
      })
    );
    expect(
      normalizer.normalize(
        toolOutput(childCallId, 'between waits', 'process-long', sourceCallId, 'run_command_wait')
      )
    ).toEqual([]);

    normalizer.normalize(
      toolEvent({
        type: 'tool.completed',
        toolName: 'run_command_wait',
        callId: childCallId,
        parentCallId: sourceCallId
      })
    );
    const nextChildCallId = 'next-command-between-waits';
    normalizer.normalize(
      toolEvent({
        type: 'tool.started',
        toolName: 'run_command',
        callId: nextChildCallId,
        parentCallId: sourceCallId,
        input: { command: 'next command' }
      })
    );
    normalizer.normalize(
      toolEvent({
        type: 'tool.started',
        toolName: 'run_code_wait',
        callId: 'outer-wait-2',
        input: { cellId: 'cell-long', yieldMs: 30_000 },
        turnId: 'turn-3'
      })
    );
    const secondWaitProgress = normalizer.normalize(
      toolOutput(nextChildCallId, 'second resumed snapshot', 'process-next', sourceCallId)
    );
    expect(secondWaitProgress[0]).toMatchObject({
      itemId: 'mar-agent-tool:outer-wait-2',
      status: 'IN_PROGRESS'
    });

    const finished = normalizer.normalize(
      toolEvent({
        type: 'tool.completed',
        toolName: 'run_code_wait',
        callId: 'outer-wait-2',
        summary: 'Cell completed.',
        data: { cellId: 'cell-long', status: 'completed' },
        turnId: 'turn-3'
      })
    );
    expect(finished[0]).toMatchObject({
      itemId: 'mar-agent-tool:outer-wait-2',
      status: 'COMPLETED'
    });
    expect(
      normalizer.normalize(
        toolOutput(
          childCallId,
          'late after terminal cell',
          'process-long',
          sourceCallId,
          'run_command_wait'
        )
      )
    ).toEqual([]);
    expectValidConversationItems([
      ...sourceStart,
      ...sourceProgress,
      ...yielded,
      ...firstWaitStart,
      ...firstWaitProgress,
      ...firstWaitYield,
      ...secondWaitProgress,
      ...finished
    ]);
  });
  it('drops retained-cell output after a new Execution starts', () => {
    const normalizer = new MarAgentConversationNormalizer();
    const sourceCallId = 'previous-execution-cell';
    normalizer.normalize(
      toolEvent({
        type: 'tool.started',
        toolName: 'run_code',
        callId: sourceCallId,
        input: { code: 'await tools.run_command_wait({ processId, yieldMs: 300000 });' }
      })
    );
    normalizer.normalize(
      toolEvent({
        type: 'tool.started',
        toolName: 'run_command_wait',
        callId: 'previous-execution-child',
        parentCallId: sourceCallId,
        input: { action: 'poll', processId: 'process-long' }
      })
    );
    normalizer.normalize(
      toolEvent({
        type: 'tool.completed',
        toolName: 'run_code',
        callId: sourceCallId,
        data: { cellId: 'cell-previous', status: 'running' }
      })
    );
    normalizer.normalize(
      toolEvent({
        type: 'tool.started',
        toolName: 'run_code_wait',
        callId: 'previous-execution-wait',
        input: { cellId: 'cell-previous', yieldMs: 30_000 },
        turnId: 'turn-2'
      })
    );
    normalizer.normalize(
      toolEvent({ type: 'execution.started', executionId: 'execution-2', turnId: 'turn-3' })
    );

    expect(
      normalizer.normalize(
        toolEvent({
          type: 'tool.output',
          toolName: 'run_command_wait',
          callId: 'previous-execution-child',
          parentCallId: sourceCallId,
          output: {
            processId: 'process-long',
            stdout: 'must not cross execution boundary',
            stderr: '',
            truncated: false
          }
        })
      )
    ).toEqual([]);
  });
  it('ignores output for an unknown Code Mode parent', () => {
    const normalizer = new MarAgentConversationNormalizer();
    expect(
      normalizer.normalize(
        toolOutput('unknown-child', 'must not project', 'process-1', 'unknown-parent')
      )
    ).toEqual([]);
  });
});
describe('retained wait source updates', () => {
  it.each([
    { toolName: 'run_command_wait', mode: 'snapshot', cancelled: false },
    { toolName: 'run_command_wait', mode: 'delta', cancelled: true },
    { toolName: 'run_code_wait', mode: 'delta', cancelled: false },
    { toolName: 'run_code_wait', mode: 'snapshot', cancelled: true }
  ])(
    'keeps $toolName sources through $mode output and terminal events (cancelled=$cancelled)',
    ({ toolName, mode, cancelled }) => {
      const normalizer = new MarAgentConversationNormalizer();
      const source =
        toolName === 'run_command_wait'
          ? { kind: 'SHELL', text: 'original command', cwd: '/workspace', truncated: false }
          : { kind: 'CODE', text: 'await tools.read({reads:[]});', truncated: false };
      const input =
        toolName === 'run_command_wait'
          ? { processId: 'p_123456789abc' }
          : { cellId: 'c_123456789abc' };
      const callId = 'retained-wait';
      const events = [
        toolEvent({ type: 'tool.started', toolName, callId, input }),
        toolEvent({ type: 'tool.updated', toolName, callId, data: { executionSource: source } }),
        toolEvent({
          type: 'tool.output',
          toolName,
          callId,
          output: {
            mode,
            processId: 'p_123456789abc',
            stdout: 'live output',
            stderr: '',
            truncated: false
          }
        }),
        toolEvent(
          cancelled
            ? {
                type: 'tool.failed',
                toolName,
                callId,
                code: 'MAR_AGENT_EXECUTION_CANCELLED',
                message: 'Stopped',
                data: {}
              }
            : { type: 'tool.completed', toolName, callId, summary: 'Done', data: {} }
        )
      ];
      normalizer.normalize(events[0]!);
      const running = normalizer.normalize(events[1]!);
      expect(running).toHaveLength(1);
      expect(running[0]).toMatchObject({
        status: 'IN_PROGRESS',
        payload: {
          toolPresentation: { execution: { kind: 'CONTROL', source } }
        }
      });
      const output = normalizer.normalize(events[2]!);
      expect(output[0]?.payload).toMatchObject({ toolPresentation: { execution: { source } } });
      const terminal = normalizer.normalize(events[3]!);
      expect(terminal[0]).toMatchObject({
        status: cancelled ? 'CANCELLED' : 'COMPLETED',
        payload: {
          toolPresentation: { execution: { source } }
        }
      });
      const history = projectMarAgentHistory(
        { id: 'session-1' } as NodeAgentSession,
        events.map((event) => ({ kind: 'event' as const, sequence: event.sequence, event }))
      ).flatMap((turn) => turn.items);
      expect(history).toHaveLength(1);
      expect(history[0]).toMatchObject({
        id: terminal[0]!.itemId,
        status: terminal[0]!.status,
        payload: terminal[0]!.payload
      });
      expectValidConversationItems([...running, ...output, ...terminal]);
    }
  );

  it('ignores unknown, stale, malformed and late source updates', () => {
    const normalizer = new MarAgentConversationNormalizer();
    const toolName = 'run_code_wait';
    const callId = 'source-identity';
    const data = { executionSource: { kind: 'CODE', text: 'original code', truncated: false } };
    const update = { type: 'tool.updated', toolName, callId, data };
    expect(normalizer.normalize(toolEvent(update))).toEqual([]);
    normalizer.normalize(
      toolEvent({ type: 'tool.started', toolName, callId, input: { cellId: 'c_123456789abc' } })
    );
    for (const changes of [
      { executionId: 'stale' },
      { turnId: 'stale' },
      { toolName: 'run_command_wait' },
      { data: { executionSource: { kind: 'OTHER', text: 'invalid' } } }
    ])
      expect(normalizer.normalize(toolEvent({ ...update, ...changes }))).toEqual([]);
    expect(normalizer.normalize(toolEvent(update))).toHaveLength(1);
    normalizer.normalize(toolEvent({ type: 'tool.completed', toolName, callId, summary: 'Done' }));
    expect(normalizer.normalize(toolEvent(update))).toEqual([]);
  });
});
