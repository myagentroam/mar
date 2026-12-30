import {
  toolEvent,
  toolOutput,
  expectValidConversationItems
} from './support/mar-agent-tool-output-projection-fixture.js';
import { describe, expect, it } from 'vitest';
import { conversationItemSchema } from '@myagentroam/protocol';
import { MarAgentConversationNormalizer } from '../../src/runner/mar-agent/conversation-normalizer.js';
import { formatReadEventOutput } from '../../../mar-agent/src/tools/local/read.js';
import { projectMarAgentHistory } from '../../src/runner/mar-agent/history-projection.js';
import {
  publicCodeObservations,
  publicOutputTruncation,
  structuredToolEventData
} from '../../../mar-agent/src/tools/output-projection.js';
import type { NodeAgentSession } from '../../src/session/contracts.js';

describe('MAR Agent live tool output projection', () => {
  it.each(['run_code', 'run_command'])(
    'drops previous %s input when replay starts at a receipt',
    (toolName) => {
      const normalizer = new MarAgentConversationNormalizer();
      const call = { toolName, callId: 'reused' };
      const input = toolName === 'run_code' ? { code: 'old-source' } : { command: 'old-source' };
      normalizer.normalize(toolEvent({ ...call, type: 'tool.started', input }));
      const receipt = {
        ...call,
        type: 'tool.completed',
        summary: 'done',
        data: { stdout: 'done', exitCode: 0 }
      };
      expect(JSON.stringify(normalizer.normalize(toolEvent(receipt)))).toContain('old-source');
      normalizer.normalize(toolEvent({ type: 'execution.started', executionId: 'next' }));
      const replay = toolEvent({ ...receipt, executionId: 'next', turnId: 'next-turn' });
      expect(normalizer.normalize(replay)).toEqual(
        new MarAgentConversationNormalizer().normalize(replay)
      );
    }
  );

  it('keeps execution metadata outside the public output budget', () => {
    const normalizer = new MarAgentConversationNormalizer();
    const stdout = '\u0001'.repeat(10_000);
    const stderr = '\u0002'.repeat(10_000);
    const source = { kind: 'SHELL', text: '"'.repeat(10_000), truncated: false };
    normalizer.normalize(
      toolEvent({
        type: 'tool.started',
        toolName: 'run_command_wait',
        callId: 'metadata-budget',
        input: { processId: 'p' }
      })
    );
    const [item] = normalizer.normalize(
      toolEvent({
        type: 'tool.completed',
        toolName: 'run_command_wait',
        callId: 'metadata-budget',
        summary: '',
        data: { stdout, stderr, exitCode: 0, executionSource: source }
      })
    );
    expect(item?.payload.output).toEqual({
      blocks: [
        { channel: 'STDOUT', text: stdout },
        { channel: 'STDERR', text: stderr }
      ]
    });
    expect(item?.payload.toolPresentation).toMatchObject({ execution: { source } });
    expect(item?.payload.toolPresentation).not.toHaveProperty('execution.output');
    expectValidConversationItems(item ? [item] : []);
  });
  it('does not infer output truncation from an unrelated run_command_wait event flag', () => {
    const normalizer = new MarAgentConversationNormalizer();
    normalizer.normalize(
      toolEvent({
        type: 'tool.started',
        toolName: 'run_command_wait',
        callId: 'wait',
        input: { processId: 'p' }
      })
    );
    const [item] = normalizer.normalize(
      toolEvent({
        type: 'tool.completed',
        toolName: 'run_command_wait',
        callId: 'wait',
        summary: 'clipped summary',
        truncated: true,
        data: { stdout: 'complete', stderr: '', exitCode: 0 }
      })
    );
    expect(item?.payload.output).toEqual({
      blocks: [
        { channel: 'STDOUT', text: 'complete' },
        { channel: 'STDERR', text: '' }
      ]
    });
    expectValidConversationItems(item ? [item] : []);
  });
  it('does not mark two complete Code output channels truncated merely because their combined preview exceeds 10K', () => {
    const normalizer = new MarAgentConversationNormalizer();
    normalizer.normalize(
      toolEvent({
        type: 'tool.started',
        toolName: 'run_code',
        callId: 'code',
        input: { code: 'run()' }
      })
    );
    normalizer.normalize(
      toolEvent({
        type: 'tool.started',
        toolName: 'run_command',
        callId: 'child',
        parentCallId: 'code',
        input: { command: 'run' }
      })
    );
    const [item] = normalizer.normalize(
      toolEvent({
        type: 'tool.output',
        toolName: 'run_command',
        callId: 'child',
        parentCallId: 'code',
        output: {
          processId: 'p',
          mode: 'snapshot',
          stdout: 'a'.repeat(6000),
          stderr: 'b'.repeat(6000),
          truncated: false,
          displayOutput: {
            stdout: 'a'.repeat(6000),
            stderr: 'b'.repeat(6000),
            stdoutDroppedBytes: 0,
            stderrDroppedBytes: 0
          }
        }
      })
    );
    expect(item?.payload.output).toEqual({
      blocks: [
        { channel: 'STDOUT', text: 'a'.repeat(6000) },
        { channel: 'STDERR', text: 'b'.repeat(6000) }
      ]
    });
    expectValidConversationItems(item ? [item] : []);
  });
  it('keeps a truncated ordinary-tool summary as an explicitly bounded summary, not output', () => {
    const normalizer = new MarAgentConversationNormalizer();
    normalizer.normalize(
      toolEvent({ type: 'tool.started', toolName: 'custom', callId: 'summary-only', input: {} })
    );
    const [item] = normalizer.normalize(
      toolEvent({
        type: 'tool.completed',
        toolName: 'custom',
        callId: 'summary-only',
        summary: 'truncated summary',
        summaryTruncated: true,
        truncated: true
      })
    );
    expect(item?.payload).toMatchObject({
      outputSummary: 'truncated summary',
      outputSummaryTruncated: true
    });
    expect(item?.payload).not.toHaveProperty('output');
    expectValidConversationItems(item ? [item] : []);
  });
  it('does not attribute a truncated event summary to complete public Code output', () => {
    const normalizer = new MarAgentConversationNormalizer();
    normalizer.normalize(
      toolEvent({
        type: 'tool.started',
        toolName: 'run_code',
        callId: 'complete',
        input: { code: 'observe.text()' }
      })
    );
    const result = normalizer.normalize(
      toolEvent({
        type: 'tool.completed',
        toolName: 'run_code',
        callId: 'complete',
        summary: 'summary clipped',
        summaryTruncated: true,
        truncated: true,
        data: {
          cellId: 'cell',
          status: 'completed',
          truncated: true,
          observations: [{ type: 'value', id: 'value', format: 'text', value: 'a'.repeat(3608) }]
        }
      })
    );
    expect(result[0]?.payload.output).toEqual({
      blocks: [{ channel: 'TEXT', text: 'a'.repeat(3608) }]
    });
    expectValidConversationItems(result);
  });
  it('retains earlier child output across snapshots and non-adjacent process waits', () => {
    const normalizer = new MarAgentConversationNormalizer();
    normalizer.normalize(
      toolEvent({
        type: 'tool.started',
        toolName: 'run_code',
        callId: 'code',
        input: { code: 'run()' }
      })
    );
    const child = (callId: string) =>
      normalizer.normalize(
        toolEvent({
          type: 'tool.started',
          toolName: 'run_command',
          callId,
          parentCallId: 'code',
          input: { command: callId }
        })
      );
    const output = (callId: string, mode: 'delta' | 'snapshot', text: string) =>
      normalizer.normalize(
        toolEvent({
          type: 'tool.output',
          toolName: 'run_command',
          callId,
          parentCallId: 'code',
          output: {
            processId: callId,
            mode,
            stdout: text,
            stderr: '',
            truncated: false,
            displayOutput: {
              stdout: text,
              stderr: '',
              stdoutDroppedBytes: 0,
              stderrDroppedBytes: 0
            }
          }
        })
      );
    child('one');
    output('one', 'delta', 'A');
    normalizer.normalize(
      toolEvent({
        type: 'tool.completed',
        toolName: 'run_command',
        callId: 'one',
        parentCallId: 'code',
        summary: 'A'
      })
    );
    child('two');
    output('two', 'delta', 'B');
    const result = output('two', 'snapshot', 'BC');
    expect(result[0]?.payload.output).toMatchObject({
      blocks: [{ channel: 'STDOUT', text: expect.stringContaining('A') }]
    });
    expect(result[0]?.payload.output).toMatchObject({
      blocks: [{ channel: 'STDOUT', text: expect.stringContaining('BC') }]
    });
    expectValidConversationItems(result);
    normalizer.normalize(
      toolEvent({
        type: 'tool.completed',
        toolName: 'run_command',
        callId: 'two',
        parentCallId: 'code',
        summary: 'BC'
      })
    );
    normalizer.normalize(
      toolEvent({
        type: 'tool.started',
        toolName: 'run_command_wait',
        callId: 'poll',
        parentCallId: 'code',
        input: { processId: 'two' }
      })
    );
    const poll = normalizer.normalize(
      toolEvent({
        type: 'tool.output',
        toolName: 'run_command_wait',
        callId: 'poll',
        parentCallId: 'code',
        output: {
          processId: 'two',
          mode: 'snapshot',
          stdout: 'BCD',
          stderr: '',
          truncated: false,
          displayOutput: { stdout: 'BCD', stderr: '', stdoutDroppedBytes: 0, stderrDroppedBytes: 0 }
        }
      })
    );
    expect(poll[0]?.payload.output).toEqual({ blocks: [{ channel: 'STDOUT', text: 'ABCD' }] });
    normalizer.normalize(
      toolEvent({
        type: 'tool.completed',
        toolName: 'run_command_wait',
        callId: 'poll',
        parentCallId: 'code',
        summary: 'BCD'
      })
    );
    normalizer.normalize(
      toolEvent({
        type: 'tool.started',
        toolName: 'run_command_wait',
        callId: 'revisit',
        parentCallId: 'code',
        input: { processId: 'one' }
      })
    );
    const revisited = normalizer.normalize(
      toolEvent({
        type: 'tool.output',
        toolName: 'run_command_wait',
        callId: 'revisit',
        parentCallId: 'code',
        output: {
          processId: 'one',
          mode: 'snapshot',
          stdout: 'A',
          stderr: '',
          truncated: false,
          displayOutput: { stdout: 'A', stderr: '', stdoutDroppedBytes: 0, stderrDroppedBytes: 0 }
        }
      })
    );
    expect(revisited[0]?.payload.output).toEqual({ blocks: [{ channel: 'STDOUT', text: 'ABCD' }] });
    expectValidConversationItems(revisited);
  });
  it('bounds completed child output and marks discarded head when a later child resynchronizes', () => {
    const normalizer = new MarAgentConversationNormalizer();
    normalizer.normalize(
      toolEvent({
        type: 'tool.started',
        toolName: 'run_code',
        callId: 'code',
        input: { code: 'run()' }
      })
    );
    for (let i = 0; i < 4; i++) {
      const callId = `child-${i}`;
      normalizer.normalize(
        toolEvent({
          type: 'tool.started',
          toolName: 'run_command',
          callId,
          parentCallId: 'code',
          input: { command: callId }
        })
      );
      const text = `${String(i).repeat(5000)}🦊`;
      normalizer.normalize(
        toolEvent({
          type: 'tool.output',
          toolName: 'run_command',
          callId,
          parentCallId: 'code',
          output: {
            processId: callId,
            mode: 'delta',
            stdout: text,
            stderr: '',
            truncated: false,
            displayOutput: {
              stdout: text,
              stderr: '',
              stdoutDroppedBytes: 0,
              stderrDroppedBytes: 0
            }
          }
        })
      );
      normalizer.normalize(
        toolEvent({
          type: 'tool.completed',
          toolName: 'run_command',
          callId,
          parentCallId: 'code',
          summary: ''
        })
      );
    }
    normalizer.normalize(
      toolEvent({
        type: 'tool.started',
        toolName: 'run_command',
        callId: 'last',
        parentCallId: 'code',
        input: { command: 'last' }
      })
    );
    const result = normalizer.normalize(
      toolEvent({
        type: 'tool.output',
        toolName: 'run_command',
        callId: 'last',
        parentCallId: 'code',
        output: {
          processId: 'last',
          mode: 'snapshot',
          stdout: 'TAIL',
          stderr: '',
          truncated: false,
          displayOutput: {
            stdout: 'TAIL',
            stderr: '',
            stdoutDroppedBytes: 0,
            stderrDroppedBytes: 0
          }
        }
      })
    );
    expect(result[0]?.payload.output).toMatchObject({
      blocks: [{ channel: 'STDOUT', text: expect.stringMatching(/TAIL$/) }],
      truncation: 'HEAD'
    });
    expectValidConversationItems(result);
  });
  it('routes a later-execution retained cell frame only to its current wait call', () => {
    const normalizer = new MarAgentConversationNormalizer();
    const old = normalizer.normalize(
      toolEvent({
        type: 'tool.started',
        toolName: 'run_code',
        callId: 'old',
        executionId: 'old-execution',
        input: { code: 'run()' }
      })
    )[0];
    normalizer.normalize(
      toolEvent({
        type: 'tool.completed',
        toolName: 'run_code',
        callId: 'old',
        executionId: 'old-execution',
        data: { cellId: 'cell', status: 'running' }
      })
    );
    normalizer.normalize(toolEvent({ type: 'execution.started', executionId: 'new-execution' }));
    normalizer.normalize(
      toolEvent({
        type: 'tool.started',
        toolName: 'run_code_wait',
        callId: 'wait',
        executionId: 'new-execution',
        input: { cellId: 'cell' }
      })
    );
    const items = normalizer.normalize(
      toolEvent({
        type: 'tool.output',
        toolName: 'run_code_wait',
        callId: 'wait',
        executionId: 'new-execution',
        output: {
          processId: 'process',
          mode: 'delta',
          stdout: 'new',
          stderr: 'err',
          truncated: false
        }
      })
    );
    expect(items).toMatchObject([
      {
        itemId: 'mar-agent-tool:wait',
        append: 'output',
        payload: {
          output: {
            blocks: [
              { channel: 'STDOUT', text: 'new' },
              { channel: 'STDERR', text: 'err' }
            ]
          }
        }
      }
    ]);
    expect(old?.itemId).toBe('mar-agent-tool:old');
    expectValidConversationItems(items);
  });
  it('routes direct and nested true deltas to their actual call without merging process identities', () => {
    const normalizer = new MarAgentConversationNormalizer();
    normalizer.normalize(
      toolEvent({
        type: 'tool.started',
        toolName: 'run_command',
        callId: 'direct',
        input: { command: 'run' }
      })
    );
    normalizer.normalize(
      toolEvent({
        type: 'tool.started',
        toolName: 'run_command_wait',
        callId: 'wait',
        input: { processId: 'p1' }
      })
    );
    normalizer.normalize(
      toolEvent({
        type: 'tool.started',
        toolName: 'run_code',
        callId: 'code',
        input: { code: 'run()' }
      })
    );
    normalizer.normalize(
      toolEvent({
        type: 'tool.started',
        toolName: 'run_command',
        callId: 'inner',
        parentCallId: 'code',
        input: { command: 'run' }
      })
    );
    const delta = (callId: string, toolName: string, parentCallId?: string) =>
      normalizer.normalize(
        toolEvent({
          type: 'tool.output',
          callId,
          toolName,
          ...(parentCallId ? { parentCallId } : {}),
          output: {
            processId: 'p1',
            mode: 'delta',
            stdout: 'new',
            stderr: 'err',
            truncated: false,
            displayOutput: {
              stdout: 'oldernew',
              stderr: 'err',
              stdoutDroppedBytes: 0,
              stderrDroppedBytes: 0
            }
          }
        })
      );
    for (const [items, id] of [
      [delta('direct', 'run_command'), 'direct'],
      [delta('wait', 'run_command_wait'), 'wait'],
      [delta('inner', 'run_command', 'code'), 'code']
    ] as const) {
      expect(items).toMatchObject([
        {
          itemId: `mar-agent-tool:${id}`,
          append: 'output',
          payload: {
            output: {
              blocks: [
                { channel: 'STDOUT', text: 'new' },
                { channel: 'STDERR', text: 'err' }
              ]
            }
          }
        }
      ]);
      expectValidConversationItems(items);
    }
  });
  it.each(['FETCH_FAILED', 'MAR_AGENT_CANCELLED'])(
    'keeps %s failure output and status independent',
    (code) => {
      const normalizer = new MarAgentConversationNormalizer();
      normalizer.normalize(
        toolEvent({
          type: 'tool.started',
          toolName: 'web_fetch',
          callId: 'failed-fetch',
          input: {}
        })
      );
      const items = normalizer.normalize(
        toolEvent({
          type: 'tool.failed',
          toolName: 'web_fetch',
          callId: 'failed-fetch',
          code,
          message: '  Request stopped.\n'
        })
      );
      expect(items[0]).toMatchObject({
        status: code === 'MAR_AGENT_CANCELLED' ? 'CANCELLED' : 'FAILED',
        payload: { errorMessage: '  Request stopped.\n', errorCode: code }
      });
      expect(items[0]?.payload).not.toHaveProperty('output');
      expectValidConversationItems(items);
    }
  );
  it.each(['read', 'web_fetch', 'web_search', 'skill', 'agent_wait'])(
    'publishes authoritative %s output with matching replay semantics',
    (toolName) => {
      const normalizer = new MarAgentConversationNormalizer();
      const started = toolEvent({
        type: 'tool.started',
        toolName,
        callId: 'public-output',
        input: {}
      });
      const text = `${'x'.repeat(10_100)}\nlast line\n`;
      const read = formatReadEventOutput([
        {
          path: 'sample.txt',
          text,
          content: text,
          encoding: 'utf-8',
          newline: 'lf',
          startLine: 1,
          endLine: 2,
          eof: true,
          truncated: false
        }
      ]);
      const completed = toolEvent({
        type: 'tool.completed',
        toolName,
        callId: 'public-output',
        summary: toolName === 'read' ? read.summary : 'bounded summary',
        ...(toolName === 'read' ? { summaryTruncated: read.truncated } : {}),
        data: toolName === 'read' ? structuredToolEventData('read', { ...read.data }) : text
      });
      expect(normalizer.normalize(started)[0]?.payload).not.toHaveProperty('output');
      const items = normalizer.normalize(completed);
      expect(items[0]?.payload).toMatchObject({
        output:
          toolName === 'read'
            ? { blocks: [{ channel: 'TEXT', text: read.summary }], truncation: 'SOURCE' }
            : { blocks: [{ channel: 'TEXT', text: text.slice(-10_000) }], truncation: 'HEAD' }
      });
      expectValidConversationItems(items);
      const replay = new MarAgentConversationNormalizer();
      replay.normalize(started);
      expect(replay.normalize(completed)).toEqual(items);
      const empty = normalizer.normalize(
        toolEvent({
          type: 'tool.completed',
          toolName,
          callId: 'public-output',
          summary: '',
          data:
            toolName === 'read'
              ? structuredToolEventData('read', { ...formatReadEventOutput([]).data })
              : ''
        })
      );
      expect(empty[0]?.payload).toMatchObject({ output: { blocks: [] } });
    }
  );
  it.each([
    ['without prior presentation', undefined, 'before failure', undefined],
    ['over stale presentation', 'stale observation', 'retained tail', 'HEAD'],
    ['with source truncation', undefined, 'partial observation', 'SOURCE'],
    ['with empty terminal observations', 'stale observation', '', undefined],
    ['without terminal data', 'stored observation', undefined, undefined]
  ] as const)(
    'keeps failed Code observations %s in live output and history',
    (_condition, priorText, terminalText, truncation) => {
      const normalizer = new MarAgentConversationNormalizer();
      const result = (text: string, direction?: 'HEAD' | 'SOURCE') =>
        structuredToolEventData('run_code', {
          cellId: 'cell',
          status: 'failed',
          ...(direction === undefined ? {} : { truncated: true }),
          ...(direction === 'HEAD' ? { outputHeadTruncated: true } : {}),
          observations: text
            ? [
                {
                  type: 'value',
                  id: 'observation',
                  format: 'text',
                  value: text,
                  truncated: direction === 'SOURCE'
                }
              ]
            : [],
          error: { code: 'MAR_AGENT_CODE_FAILED', message: 'Cell failed.' }
        });
      const input = { code: 'observe.text("before failure");\nthrow new Error("Cell failed.");' };
      const started = toolEvent({
        type: 'tool.started',
        toolName: 'run_code',
        callId: 'failed-code',
        input,
        ...(priorText === undefined ? {} : { data: result(priorText) })
      });
      const data = terminalText === undefined ? undefined : result(terminalText, truncation);
      const failed = toolEvent({
        type: 'tool.failed',
        toolName: 'run_code',
        callId: 'failed-code',
        code: 'MAR_AGENT_CODE_FAILED',
        message: 'Cell failed.',
        ...(data === undefined
          ? {}
          : { data, outputTruncation: publicOutputTruncation('run_code', data) })
      });
      const startItems = normalizer.normalize(started);
      const items = normalizer.normalize(failed);
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({
        itemId: startItems[0]!.itemId,
        kind: 'command_execution',
        status: 'FAILED',
        payload: {
          command: input.code,
          cwd: null,
          exitCode: null,
          output: {
            blocks: [{ channel: 'TEXT', text: terminalText ?? priorText }],
            ...(truncation === undefined ? {} : { truncation })
          },
          toolPresentation: {
            execution: {
              kind: 'CODE',
              toolName: 'run_code',
              error: { code: 'MAR_AGENT_CODE_FAILED', message: 'Cell failed.' }
            }
          }
        }
      });
      expect(items[0]).not.toHaveProperty('append');
      if (truncation === undefined)
        expect(items[0]?.payload.output).not.toHaveProperty('truncation');
      expectValidConversationItems([...startItems, ...items]);
      const history = projectMarAgentHistory(
        { id: 'session-1' } as NodeAgentSession,
        [started, failed].map((event) => ({
          kind: 'event' as const,
          sequence: event.sequence,
          event
        }))
      ).flatMap((turn) => turn.items);
      expect(history).toHaveLength(1);
      expect(history[0]).toMatchObject({
        id: items[0]!.itemId,
        status: 'FAILED',
        payload: items[0]!.payload
      });
      expect(conversationItemSchema.parse(history[0])).toBeDefined();
    }
  );
  it.each([
    ['MAR_AGENT_CODE_FAILED', 'FAILED'],
    ['MAR_AGENT_CANCELLED', 'CANCELLED'],
    ['MAR_AGENT_EXECUTION_CANCELLED', 'CANCELLED']
  ] as const)('keeps a plain Code failure %s separate from output', (code, status) => {
    const normalizer = new MarAgentConversationNormalizer();
    const started = normalizer.normalize(
      toolEvent({
        type: 'tool.started',
        toolName: 'run_code',
        callId: 'plain-failure',
        input: 'run()'
      })
    );
    const items = normalizer.normalize(
      toolEvent({
        type: 'tool.failed',
        toolName: 'run_code',
        callId: 'plain-failure',
        code,
        message: 'Stopped.'
      })
    );
    expect(items[0]).toMatchObject({
      itemId: started[0]!.itemId,
      status,
      payload: {
        command: 'run()',
        toolPresentation: { execution: { error: { code, message: 'Stopped.' } } }
      }
    });
    expect(items[0]?.payload).not.toHaveProperty('output');
    expectValidConversationItems(items);
  });
  it.each([
    ['run_code', ''],
    ['run_code_wait', ''],
    ['run_code', 'before failure'],
    ['run_code_wait', 'before failure']
  ] as const)(
    'shows %s result errors without replacing the call status (observation: %s)',
    (toolName, text) => {
      const normalizer = new MarAgentConversationNormalizer();
      const started = toolEvent({
        type: 'tool.started',
        toolName,
        callId: 'failed-cell',
        input: toolName === 'run_code' ? { code: 'run()' } : { cellId: 'cell' }
      });
      const data = structuredToolEventData(toolName, {
        cellId: 'cell',
        status: 'failed',
        observations: text
          ? [{ type: 'value', id: 'partial', format: 'text', value: text, truncated: false }]
          : [],
        error: { code: 'MAR_AGENT_CODE_FAILED', message: 'The command failed.' }
      });
      const completed = toolEvent({
        type: 'tool.completed',
        toolName,
        callId: 'failed-cell',
        data
      });
      normalizer.normalize(started);
      const items = normalizer.normalize(completed);
      expect(items[0]).toMatchObject({
        itemId: 'mar-agent-tool:failed-cell',
        kind: 'command_execution',
        status: 'COMPLETED',
        payload: {
          output: { blocks: [{ channel: 'TEXT', text }] },
          toolPresentation: {
            execution: {
              error: { code: 'MAR_AGENT_CODE_FAILED', message: 'The command failed.' }
            }
          }
        }
      });
      if (toolName === 'run_code_wait')
        expect(items[0]?.payload.toolPresentation).toMatchObject({
          execution: { kind: 'CONTROL', toolName, action: 'poll', targetId: 'cell' }
        });
      expectValidConversationItems(items);
      const history = projectMarAgentHistory(
        { id: 'session-1' } as NodeAgentSession,
        [started, completed].map((event) => ({
          kind: 'event' as const,
          sequence: event.sequence,
          event
        }))
      );
      expect(history.flatMap((turn) => turn.items)[0]?.payload).toMatchObject(items[0]!.payload);
    }
  );
  it.each(['run_code', 'run_code_wait'] as const)(
    'keeps explicit SDK head truncation for %s terminal output and history',
    (toolName) => {
      const normalizer = new MarAgentConversationNormalizer();
      const started = toolEvent({
        type: 'tool.started',
        toolName,
        callId: 'head-output',
        input: toolName === 'run_code' ? { code: 'run()' } : { cellId: 'cell' }
      });
      normalizer.normalize(started);
      const data = structuredToolEventData(toolName, {
        cellId: 'cell',
        status: 'completed',
        truncated: true,
        outputHeadTruncated: true,
        observations: [
          {
            type: 'value',
            id: 'tail',
            format: 'text',
            value: 'retained tail',
            truncated: false
          }
        ]
      });
      const completed = toolEvent({
        type: 'tool.completed',
        toolName,
        callId: 'head-output',
        data,
        outputTruncation: publicOutputTruncation(toolName, data),
        truncated: true
      });
      const items = normalizer.normalize(completed);
      expect(items[0]?.payload.output).toEqual({
        blocks: [{ channel: 'TEXT', text: 'retained tail' }],
        truncation: 'HEAD'
      });
      expect(items[0]).not.toHaveProperty('append');
      expectValidConversationItems(items);
      const history = projectMarAgentHistory(
        { id: 'session-1' } as NodeAgentSession,
        [started, completed].map((event) => ({
          kind: 'event' as const,
          sequence: event.sequence,
          event
        }))
      );
      expect(history.flatMap((turn) => turn.items)[0]?.payload).toMatchObject(items[0]!.payload);
    }
  );
  it.each(['run_code', 'run_code_wait'] as const)(
    'does not infer a discarded head from generic %s source truncation',
    (toolName) => {
      const normalizer = new MarAgentConversationNormalizer();
      const started = toolEvent({
        type: 'tool.started',
        toolName,
        callId: 'source-truncation',
        input: toolName === 'run_code' ? { code: 'run()' } : { cellId: 'cell' }
      });
      normalizer.normalize(started);
      const data = structuredToolEventData(toolName, {
        cellId: 'cell',
        status: 'completed',
        truncated: true,
        observations: [
          { type: 'value', id: 'partial', format: 'text', value: 'partial', truncated: true }
        ]
      });
      const completed = toolEvent({
        type: 'tool.completed',
        toolName,
        callId: 'source-truncation',
        data,
        outputTruncation: publicOutputTruncation(toolName, data),
        truncated: true
      });
      const items = normalizer.normalize(completed);
      expect(items[0]?.payload.output).toEqual({
        blocks: [{ channel: 'TEXT', text: 'partial' }],
        truncation: 'SOURCE'
      });
      expectValidConversationItems(items);
      const history = projectMarAgentHistory(
        { id: 'session-1' } as NodeAgentSession,
        [started, completed].map((event) => ({
          kind: 'event' as const,
          sequence: event.sequence,
          event
        }))
      );
      expect(history.flatMap((turn) => turn.items)[0]?.payload).toMatchObject(items[0]!.payload);
    }
  );
  it('retains the latest long SDK observations through terminal normalization', () => {
    const normalizer = new MarAgentConversationNormalizer();
    normalizer.normalize(
      toolEvent({
        type: 'tool.started',
        toolName: 'run_code',
        callId: 'long-code',
        input: { code: 'run()' }
      })
    );
    const data = structuredToolEventData('run_code', {
      cellId: 'cell',
      status: 'completed',
      observations: [
        {
          type: 'tool_result',
          id: 'one',
          source: { callId: 'inner', toolName: 'run_command', input: {} },
          outcome: 'completed',
          result: {
            content: '{"stdout":"wrapped"}',
            data: { stdout: 'x'.repeat(10_100) + '😀TAIL', stderr: 'stderr' }
          }
        },
        { type: 'value', id: 'two', format: 'text', value: 'later observation' }
      ]
    });
    const terminal = normalizer.normalize(
      toolEvent({
        type: 'tool.completed',
        toolName: 'run_code',
        callId: 'long-code',
        data,
        outputTruncation: publicOutputTruncation('run_code', data)
      })
    );
    expect(terminal[0]?.payload).toMatchObject({
      output: {
        truncation: 'HEAD',
        blocks: [
          { channel: 'STDOUT', text: expect.stringMatching(/😀TAIL$/u) },
          { channel: 'STDERR', text: 'stderr' },
          { channel: 'TEXT', text: 'later observation' }
        ]
      }
    });
    expectValidConversationItems(terminal);
  });
  it('uses the public tail snapshot for Code Mode live output, including JSON text', () => {
    const normalizer = new MarAgentConversationNormalizer();
    normalizer.normalize(
      toolEvent({
        type: 'tool.started',
        toolName: 'run_code',
        callId: 'outer-live',
        input: { code: 'run()' }
      })
    );
    normalizer.normalize(
      toolEvent({
        type: 'tool.started',
        toolName: 'run_command',
        callId: 'inner-live',
        parentCallId: 'outer-live',
        input: { command: 'run' }
      })
    );
    const json = normalizer.normalize(
      toolOutput('inner-live', '{"valid":true}', 'process-1', 'outer-live')
    );
    expect(json[0]?.payload.output).toMatchObject({
      blocks: [{ channel: 'STDOUT', text: '{"valid":true}' }]
    });
    const long = normalizer.normalize(
      toolEvent({
        type: 'tool.output',
        toolName: 'run_command',
        callId: 'inner-live',
        parentCallId: 'outer-live',
        output: {
          processId: 'process-1',
          stdout: 'old model buffer',
          stderr: '',
          truncated: true,
          displayOutput: {
            stdout: 'x'.repeat(10_100) + '😀tail',
            stderr: 'rg: error: unclosed group',
            stdoutDroppedBytes: 5,
            stderrDroppedBytes: 0
          }
        }
      })
    );
    expect(long[0]?.payload).toMatchObject({
      output: {
        truncation: 'HEAD',
        blocks: [
          { channel: 'STDOUT', text: expect.stringMatching(/😀tail$/u) },
          { channel: 'STDERR', text: 'rg: error: unclosed group' }
        ]
      }
    });
    expectValidConversationItems([...json, ...long]);
  });
  it.each(['run_code', 'run_code_wait'] as const)(
    'keeps stderr-only live %s snapshots separate and replaces them at completion',
    (toolName) => {
      const normalizer = new MarAgentConversationNormalizer();
      normalizer.normalize(
        toolEvent({ type: 'tool.started', toolName, callId: 'outer', input: {} })
      );
      normalizer.normalize(
        toolEvent({
          type: 'tool.started',
          toolName: 'run_command',
          callId: 'inner',
          parentCallId: 'outer',
          input: {}
        })
      );
      const live = normalizer.normalize(
        toolEvent({
          type: 'tool.output',
          toolName: 'run_command',
          callId: 'inner',
          parentCallId: 'outer',
          output: {
            processId: 'process',
            stdout: '',
            stderr: 'rg: unclosed group',
            truncated: false
          }
        })
      );
      expect(live[0]).toMatchObject({
        status: 'IN_PROGRESS',
        payload: {
          output: { blocks: [{ channel: 'STDERR', text: 'rg: unclosed group' }] }
        }
      });
      const completed = normalizer.normalize(
        toolEvent({ type: 'tool.completed', toolName, callId: 'outer', data: { observations: [] } })
      );
      expect(completed[0]?.payload.output).toEqual({ blocks: [{ channel: 'TEXT', text: '' }] });
      expectValidConversationItems([...live, ...completed]);
    }
  );
  it.each([
    ['run_code', 'skill_load', { name: 'demo' }, 'SKILL', '{"success":true}'],
    ['run_code_wait', 'skill_load', { name: 'demo' }, 'SKILL', '{"success":true}'],
    ['run_code', 'connector_load', { name: 'office' }, 'SKILL', '{"success":true}'],
    ['run_code', 'read', { reads: [{ path: 'sample.txt' }] }, 'READ', 'File contents\n'],
    ['run_code_wait', 'web_fetch', { url: 'https://example.test/' }, 'WEB_FETCH', 'Page contents'],
    ['run_code', 'web_search', { query: 'example' }, 'WEB_SEARCH', 'Search results']
  ] as const)(
    'keeps %s output unchanged alongside the native %s card',
    (toolName, nestedName, input, kind, content) => {
      const normalizer = new MarAgentConversationNormalizer();
      const nested = { toolName: nestedName, callId: 'nested-call', parentCallId: 'cell' };
      normalizer.normalize(toolEvent({ type: 'tool.started', ...nested, input }));
      const card = normalizer.normalize(
        toolEvent({
          type: 'tool.completed',
          ...nested,
          summary: 'Separate card summary',
          data: input
        })
      );
      expect(card).toMatchObject([{ kind: 'tool_call', payload: { toolPresentation: { kind } } }]);
      const outerCall = { toolName, callId: toolName === 'run_code' ? 'cell' : 'wait' };
      normalizer.normalize(
        toolEvent({
          type: 'tool.started',
          ...outerCall,
          input: toolName === 'run_code' ? { code: 'load()' } : { cellId: 'c_cell' }
        })
      );
      const outer = normalizer.normalize(
        toolEvent({
          type: 'tool.completed',
          ...outerCall,
          data: structuredToolEventData(
            toolName,
            publicCodeObservations(
              [
                { type: 'value', id: 'before', format: 'text', value: 'before' },
                {
                  type: 'tool_result',
                  id: 'observed-result',
                  source: { callId: nested.callId, toolName: nested.toolName, input: null },
                  outcome: 'completed',
                  result: { content }
                },
                { type: 'value', id: 'after', format: 'text', value: 'after' }
              ],
              { cellId: 'c_cell', status: 'completed' },
              new Set(['connector_load'])
            )
          )
        })
      );
      expect(outer).toMatchObject([
        {
          kind: 'command_execution',
          payload: { output: { blocks: [{ channel: 'TEXT', text: `before\n${content}\nafter` }] } }
        }
      ]);
    }
  );
});
