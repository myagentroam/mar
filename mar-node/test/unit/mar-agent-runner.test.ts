import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalAgentHost } from '../../../mar-agent/src/host.js';
import {
  SecretValue,
  type AgentEvent,
  type AgentModelConfiguration
} from '../../../mar-agent/src/index.js';
import { createAgentWithAdapter as createMarAgent } from '../../../mar-agent/src/sdk/agent.js';
import type { ModelAdapter, ModelEvent } from '../../../mar-agent/src/model/contracts.js';
import { openAgentSessionCatalog } from '../../../mar-agent/src/index.js';
import { JsonlSessionStore } from '../../../mar-agent/src/session/store/index.js';
import { JsonlSessionStore as RuntimeJsonlSessionStore } from '../../../mar-agent/dist/session/store/index.js';
import { activeSessionDirectory } from '../../../mar-agent/test/support/jsonl-session-path.js';
import { describe, expect, it, vi } from 'vitest';
import { MarAgentRunner } from '../../src/runner/mar-agent-runner.js';
import { unavailableCapabilities } from '../../src/capabilities.js';
import { NodeConnector } from '../../src/connector.js';
import { NodeDatabase, type NodeAgentSession } from '../../src/database.js';
import { MarAgentConversationNormalizer } from '../../src/runner/mar-agent/conversation-normalizer.js';
import { projectMarAgentHistory } from '../../src/runner/mar-agent/history-projection.js';
import { projectConversationWorkProcesses } from '../../src/session/runtime/work-process.js';
import { NativeSessionProjectionService } from '../../src/session/native-session-projection-service.js';
import { RunAttachmentService } from '../../src/service/run-attachment-service.js';
import { RunnerService } from '../../src/service/runner-service.js';
import { SessionLifecycleService } from '../../src/session/session-lifecycle-service.js';
import {
  conversationItemSchema,
  composerVisibleText,
  parseComposerTags,
  serializeComposerTag
} from '@myagentroam/protocol';

describe('MAR Agent attachment instructions', () => {
  it.each([false, true])('keeps image guidance inside attachment tags (mixed=%s)', (mixed) => {
    const files = [
      { name: 'shot.png', mime: 'image/png', path: '.mar/temp-files/input/shot.png' },
      ...(mixed
        ? [{ name: 'notes.txt', mime: 'text/plain', path: '.mar/temp-files/input/notes.txt' }]
        : [])
    ];
    const runner = new MarAgentRunner();
    const input = `Please inspect\n${serializeComposerTag('mar_attachments', { files })}`;
    const prepared = runner.prepareMessageInput(input, 'default');
    const parts = parseComposerTags(prepared);
    expect(parts).toHaveLength(2);
    expect(parts[1]).toMatchObject({
      kind: 'mar_attachments',
      payload: {
        files,
        instruction: 'Images are included. Use view_image only to revisit them.'
      }
    });
    expect(composerVisibleText(prepared)).toBe('Please inspect');
    expect(runner.prepareMessageInput(prepared, 'default')).toBe(prepared);
  });

  it('leaves ordinary file attachment prompts unchanged', () => {
    const input = `Read this\n${serializeComposerTag('mar_attachments', {
      files: [{ name: 'notes.txt', mime: 'text/plain', path: '.mar/temp-files/input/notes.txt' }]
    })}`;
    expect(new MarAgentRunner().prepareMessageInput(input, 'default')).toBe(input);
  });
});

function codeModeEvents(
  toolName: 'run_code' | 'run_code_wait',
  callId: string,
  status: 'completed' | 'failed',
  observations: readonly unknown[],
  options: {
    cached?: boolean;
    executionId?: string;
    input?: unknown;
    calls?: readonly unknown[];
    omitObservations?: boolean;
  } = {}
): [AgentEvent, AgentEvent] {
  const common = {
    timestamp: '2026-10-02T00:00:00.000Z',
    sessionId: 'observation-session',
    executionId: options.executionId ?? `execution-${callId}`,
    turnId: `turn-${callId}`
  };
  const started: AgentEvent = {
    ...common,
    eventId: `${callId}-started`,
    sequence: 1,
    type: 'tool.started',
    toolName,
    callId,
    input:
      options.input ??
      (toolName === 'run_code'
        ? { code: 'await tools.run_command({ command: "verify" });' }
        : { cellId: 'code-cell' })
  };
  const terminalBase = {
    ...common,
    eventId: `${callId}-terminal`,
    sequence: 2
  };
  let terminal: AgentEvent;
  if (status === 'completed') {
    const data = {
      cellId: 'code-cell',
      status: 'completed' as const,
      ...(options.cached === true ? { cached: true } : {})
    };
    if (options.calls !== undefined) Object.assign(data, { calls: options.calls });
    if (options.omitObservations !== true) Object.assign(data, { observations });
    terminal = {
      ...terminalBase,
      type: 'tool.completed',
      toolName,
      callId,
      summary: 'Code cell completed.',
      truncated: false,
      data
    };
  } else {
    terminal = {
      ...terminalBase,
      type: 'tool.failed',
      toolName,
      callId,
      code: 'MAR_AGENT_CODE_EXEC_FAILED',
      message: 'Code cell failed.'
    };
    const data = {
      cellId: 'code-cell',
      status: 'failed',
      ...(options.cached === true ? { cached: true } : {})
    };
    if (options.calls !== undefined) Object.assign(data, { calls: options.calls });
    if (options.omitObservations !== true) Object.assign(data, { observations });
    Object.assign(terminal, { data });
  }
  return [started, terminal];
}

describe('MAR Agent Node Runner', () => {
  it('restores the original activity from a replayed code result without its start', () => {
    const normalizer = new MarAgentConversationNormalizer();
    const [, end] = codeModeEvents('run_code', 'replay', 'completed', []);
    if (end.type !== 'tool.completed') throw Error('Expected a result');
    const [item] = normalizer.normalize({
      ...end,
      data: {
        cellId: 'c_replay',
        status: 'completed',
        observations: [],
        executionSource: {
          kind: 'CODE',
          text: 'observe.text(42)',
          truncated: false,
          activity: 'Check the result'
        }
      }
    });
    expect(item?.payload).toMatchObject({
      activity: 'Check the result',
      command: 'observe.text(42)'
    });
  });

  it('relays bounded live activity separately from source and reasoning through the wire schema', () => {
    const normalizer = new MarAgentConversationNormalizer();
    const [start, end] = codeModeEvents('run_code', 'step', 'completed', [], {
      input: { code: 'observe.text(42)', activity: '  Inspect\n   changes  ' }
    });
    const wire = (event: AgentEvent) => {
      const item = normalizer.normalize(event)[0]!;
      return conversationItemSchema.parse({
        ...item,
        id: item.itemId,
        sessionId: event.sessionId,
        turnId: event.turnId,
        runId: 'run',
        parentItemId: null,
        sourceSequence: 1,
        revision: 1,
        startedAt: null,
        completedAt: null
      }).payload;
    };
    expect(
      wire({
        ...start,
        type: 'reasoning.completed',
        itemId: 'reason',
        text: 'Plan',
        representation: 'summary',
        activityMode: true
      })
    ).toMatchObject({ activityMode: true });
    expect(wire(start)).toMatchObject({ command: 'observe.text(42)', activity: 'Inspect changes' });
    expect(wire(end)).toMatchObject({ activity: 'Inspect changes', command: 'observe.text(42)' });
    for (const activity of [null, undefined, '  ']) {
      expect(
        wire(
          codeModeEvents('run_code', 'blank', 'completed', [], {
            input: { code: '1', activity }
          })[0]
        )
      ).toMatchObject({ activity: null });
    }
    expect(
      wire(
        codeModeEvents('run_code', 'long', 'completed', [], {
          input: { code: '1', activity: 'x'.repeat(500) }
        })[0]
      )
    ).toMatchObject({ activity: expect.stringMatching(/^.{1,240}$/u) });
    expect(
      wire(
        codeModeEvents('run_code_wait', 'wait', 'completed', [], {
          input: { cellId: 'cell', activity: 'ignored' }
        })[0]
      )
    ).not.toHaveProperty('activity');
  });

  it('replays a real completed exec across SDK executions without duplicating Node command output', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mar-agent-exec-replay-'));
    const workspace = join(root, 'workspace');
    await mkdir(workspace);
    const model: AgentModelConfiguration = {
      id: 'exec-replay',
      name: 'Exec replay',
      protocol: 'ANTHROPIC_MESSAGES',
      baseUrl: 'https://example.test',
      apiKey: new SecretValue('test'),
      modelId: 'exec-replay',
      contextWindowTokens: 10_000,
      maxOutputTokens: 1_000,
      inputCapabilities: ['TEXT'],
      outputCapabilities: ['TEXT'],
      reasoningEfforts: [],
      hostedWebSearch: false,
      titleGeneration: false,
      codeMode: false,
      enabled: true
    };
    let round = 0;
    let processId: string | undefined;
    const adapter: ModelAdapter = {
      configuration: model,
      async *start(): AsyncIterable<ModelEvent> {
        const current = round++;
        if (current === 0 || current === 2) {
          yield {
            type: 'client_tool.call',
            callId: current === 0 ? 'start-command' : 'poll-command',
            name: current === 0 ? 'run_command' : 'run_command_wait',
            arguments:
              current === 0
                ? {
                    command: `${JSON.stringify(process.execPath)} -e "process.stdout.write('RETAINED')"`,
                    yieldMs: 5_000
                  }
                : { processId }
          };
          yield { type: 'completed', reason: 'tool_use' };
        } else {
          yield { type: 'text.completed', itemId: `answer-${current}`, text: 'done' };
          yield { type: 'completed', reason: 'completed' };
        }
      }
    };
    const agent = await createMarAgent(
      {
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: join(root, 'home'), workspace }),
        models: [model]
      },
      () => adapter
    );
    try {
      const session = await agent.createSession({ workspace, title: 'Retained exec' });
      const normalizer = new MarAgentConversationNormalizer();
      const first = session.run({ prompt: 'Run a command.' });
      const firstEvents: AgentEvent[] = [];
      for await (const event of first) firstEvents.push(event);
      await expect(first.result()).resolves.toMatchObject({ status: 'completed' });
      const started = firstEvents.find(
        (event) => event.type === 'tool.completed' && event.callId === 'start-command'
      );
      expect(started).toMatchObject({
        data: {
          status: 'completed',
          stdout: 'RETAINED',
          exitCode: 0,
          processId: expect.any(String)
        }
      });
      processId = (
        (started as Extract<AgentEvent, { type: 'tool.completed' }>).data as {
          processId?: string;
        }
      ).processId;
      const firstItems = firstEvents.flatMap((event) => normalizer.normalize(event));
      expect(
        firstItems.filter((item) => item.itemId === 'mar-agent-tool:start-command').at(-1)
      ).toMatchObject({
        kind: 'command_execution',
        payload: {
          output: {
            blocks: [
              { channel: 'STDOUT', text: 'RETAINED' },
              { channel: 'STDERR', text: '' }
            ]
          }
        }
      });

      const resumed = session.run({ prompt: 'Check the previous command.' });
      const resumedEvents: AgentEvent[] = [];
      for await (const event of resumed) resumedEvents.push(event);
      await expect(resumed.result()).resolves.toMatchObject({ status: 'completed' });
      const replayed = resumedEvents.find(
        (event) => event.type === 'tool.completed' && event.callId === 'poll-command'
      );
      expect(replayed).toMatchObject({
        data: { status: 'completed', cached: true, stdout: 'RETAINED', exitCode: 0, processId }
      });
      const resumedItems = resumedEvents
        .flatMap((event) => normalizer.normalize(event))
        .filter((item) => item.kind === 'command_execution');
      expect(resumedItems.map((item) => [item.itemId, item.status])).toEqual([
        ['mar-agent-tool:poll-command', 'IN_PROGRESS'],
        // The SDK identifies the cached command source before returning its terminal output.
        ['mar-agent-tool:poll-command', 'IN_PROGRESS'],
        ['mar-agent-tool:poll-command', 'COMPLETED']
      ]);
      expect(resumedItems[0]?.payload.toolPresentation).toMatchObject({
        kind: 'EXECUTION',
        execution: { kind: 'CONTROL' }
      });
      expect(resumedItems[1]?.payload.toolPresentation).toMatchObject({
        kind: 'EXECUTION',
        execution: {
          kind: 'CONTROL',
          source: { kind: 'SHELL', text: expect.stringContaining('RETAINED') }
        }
      });
      expect(resumedItems.at(-1)).toMatchObject({
        itemId: 'mar-agent-tool:poll-command',
        status: 'COMPLETED',
        payload: expect.objectContaining({
          output: {
            blocks: [
              { channel: 'STDOUT', text: 'RETAINED' },
              { channel: 'STDERR', text: '' }
            ]
          },
          exitCode: 0,
          toolPresentation: {
            kind: 'EXECUTION',
            execution: expect.objectContaining({
              kind: 'CONTROL',
              toolName: 'run_command_wait',
              source: expect.objectContaining({
                kind: 'SHELL',
                text: expect.stringContaining('RETAINED')
              })
            })
          }
        })
      });

      const catalog = await openAgentSessionCatalog({ homeDirectory: join(root, 'home') });
      try {
        const history = await catalog.history(session.id, { limit: 200 });
        const turns = projectMarAgentHistory(
          { id: 'node-session', runner: 'mar-agent' } as NodeAgentSession,
          history.entries
        );
        const commands = turns.flatMap((turn) =>
          turn.items
            .filter((item) => item.kind === 'command_execution')
            .map((item) => ({ turnId: turn.id, item }))
        );
        expect(commands).toHaveLength(2);
        expect(commands.map(({ item }) => item.id)).toEqual([
          'mar-agent-tool:start-command',
          'mar-agent-tool:poll-command'
        ]);
        expect(commands[0]?.turnId).not.toBe(commands[1]?.turnId);
        expect(commands.map(({ item }) => item.payload)).toEqual([
          expect.objectContaining({
            output: {
              blocks: [
                { channel: 'STDOUT', text: 'RETAINED' },
                { channel: 'STDERR', text: '' }
              ]
            }
          }),
          expect.objectContaining({
            output: {
              blocks: [
                { channel: 'STDOUT', text: 'RETAINED' },
                { channel: 'STDERR', text: '' }
              ]
            }
          })
        ]);
      } finally {
        await catalog.close();
      }
    } finally {
      await agent.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('keeps a completed command successful when a later poll finds its cache expired', () => {
    const normalizer = new MarAgentConversationNormalizer();
    const base = {
      eventId: 'event',
      sequence: 1,
      timestamp: '2026-01-01T00:00:00.000Z',
      sessionId: 'session',
      executionId: 'first',
      turnId: 'first-turn'
    };
    normalizer.normalize({
      ...base,
      type: 'tool.started',
      toolName: 'run_command',
      callId: 'start',
      input: { command: 'verify' }
    });
    const [completed] = normalizer.normalize({
      ...base,
      type: 'tool.completed',
      toolName: 'run_command',
      callId: 'start',
      summary: 'finished',
      truncated: false,
      data: {
        status: 'completed',
        processId: 'finished-process',
        stdout: 'passed',
        stderr: '',
        exitCode: 0,
        truncated: false,
        stdoutBytes: 6,
        stderrBytes: 0,
        stdoutDroppedBytes: 0,
        stderrDroppedBytes: 0
      }
    });
    const resumed = { ...base, executionId: 'second', turnId: 'second-turn' };
    const [waiting] = normalizer.normalize({
      ...resumed,
      type: 'tool.started',
      toolName: 'run_command_wait',
      callId: 'expired-poll',
      input: { action: 'poll', processId: 'finished-process' }
    });
    expect(waiting).toMatchObject({
      itemId: 'mar-agent-tool:expired-poll',
      kind: 'command_execution',
      status: 'IN_PROGRESS',
      payload: {
        command: '',
        toolPresentation: { kind: 'EXECUTION', execution: { kind: 'CONTROL' } }
      }
    });
    const [failed] = normalizer.normalize({
      ...resumed,
      type: 'tool.failed',
      toolName: 'run_command_wait',
      callId: 'expired-poll',
      code: 'MAR_AGENT_PROCESS_NOT_FOUND',
      message: 'Managed process was not found.'
    });
    expect(completed).toMatchObject({
      itemId: 'mar-agent-tool:start',
      status: 'COMPLETED',
      payload: { output: { blocks: [{ channel: 'COMBINED', text: 'passed' }] } }
    });
    expect(failed).toMatchObject({
      itemId: 'mar-agent-tool:expired-poll',
      kind: 'command_execution',
      status: 'FAILED',
      payload: {
        toolPresentation: {
          kind: 'EXECUTION',
          execution: { kind: 'CONTROL', error: { code: 'MAR_AGENT_PROCESS_NOT_FOUND' } }
        }
      }
    });
    const failedStart = new MarAgentConversationNormalizer();
    failedStart.normalize({
      ...base,
      type: 'tool.started',
      toolName: 'run_command',
      callId: 'failed-start',
      input: { command: 'missing-executable' }
    });
    expect(
      failedStart.normalize({
        ...base,
        type: 'tool.failed',
        toolName: 'run_command',
        callId: 'failed-start',
        code: 'MAR_AGENT_PROCESS_FAILED',
        message: 'Process could not be started.'
      })[0]
    ).toMatchObject({
      itemId: 'mar-agent-tool:failed-start',
      kind: 'command_execution',
      status: 'FAILED'
    });
  });

  it.each(['run_command_wait', 'run_code_wait'] as const)(
    'projects %s source without requiring the original execution in memory',
    (toolName) => {
      const normalizer = new MarAgentConversationNormalizer();
      const kind = toolName === 'run_command_wait' ? 'SHELL' : 'CODE';
      const base = {
        eventId: 'wait',
        sequence: 1,
        timestamp: '2026-10-29T00:00:00.000Z',
        sessionId: 'session',
        executionId: 'later',
        turnId: 'turn',
        toolName,
        callId: 'wait'
      };
      const input =
        toolName === 'run_command_wait' ? { processId: 'p_origin' } : { cellId: 'c_origin' };
      normalizer.normalize({ ...base, type: 'tool.started', input });
      const [item] = normalizer.normalize({
        ...base,
        type: 'tool.completed',
        summary: 'done',
        data: {
          ...input,
          status: 'completed',
          stdout: 'result',
          observations: [],
          executionSource: { kind, text: 'original source', truncated: false }
        }
      });
      expect(item?.payload.toolPresentation).toMatchObject({
        kind: 'EXECUTION',
        execution: {
          kind: 'CONTROL',
          toolName,
          action: 'poll',
          source: { kind, text: 'original source', truncated: false }
        }
      });
      expect(item?.itemId).toBe('mar-agent-tool:wait');
      expect(item?.payload.command).toBe('');
    }
  );

  it('projects only personalized Code Mode tool results through the MAR Agent handlers', () => {
    const normalizer = new MarAgentConversationNormalizer();
    const patchInput = { patch: '*** Begin Patch\n*** Add File: note.txt\n+hello\n*** End Patch' };
    const patchData = {
      files: [{ path: 'note.txt', operation: 'added' as const, addedLines: 1, deletedLines: 0 }],
      totals: { files: 1, addedLines: 1, deletedLines: 0 }
    };
    const patchObservation = {
      type: 'tool_result',
      id: 'observation-patch',
      source: { callId: 'source-patch', toolName: 'apply_patch', input: patchInput },
      outcome: 'completed',
      result: { content: 'Patch applied.', data: patchData }
    };
    const todoObservation = {
      type: 'tool_result',
      id: 'observation-todo',
      source: {
        callId: 'source-todo-read',
        toolName: 'todo_read',
        input: {}
      },
      outcome: 'completed',
      result: {
        content: 'Todo read.',
        data: {
          revision: 0,
          items: [{ id: 'todo-existing', step: 'Existing', status: 'completed' }]
        }
      }
    };
    const todoWriteObservation = {
      type: 'tool_result',
      id: 'observation-todo-write',
      source: {
        callId: 'source-todo-write',
        toolName: 'todo_write',
        input: { expectedRevision: 0, items: [{ id: 'todo-1', step: 'Verify', status: 'pending' }] }
      },
      outcome: 'completed',
      result: {
        content: 'Todo updated.',
        data: { revision: 1, items: [{ id: 'todo-1', step: 'Verify', status: 'pending' }] }
      }
    };
    const todoReadWithoutData = {
      type: 'tool_result',
      id: 'observation-todo-read-no-data',
      source: { callId: 'source-todo-read-no-data', toolName: 'todo_read', input: {} },
      outcome: 'completed',
      result: { content: '{"revision":1,"items":[]}' }
    };
    const subagentObservation = {
      type: 'tool_result',
      id: 'observation-subagent',
      source: {
        callId: 'source-agent-start',
        toolName: 'agent_start',
        input: { description: 'Inspect parser', prompt: 'Inspect the parser.', role: 'explore' }
      },
      outcome: 'completed',
      result: {
        content: 'Subagent started.',
        data: {
          agentId: 'agent-1',
          description: 'Inspect parser',
          status: 'running',
          modelName: 'Explore model'
        }
      }
    };
    const observations = [
      patchObservation,
      todoObservation,
      todoWriteObservation,
      todoReadWithoutData,
      subagentObservation,
      {
        type: 'tool_result',
        id: 'observation-command',
        source: {
          callId: 'source-exec',
          toolName: 'run_command',
          input: { command: 'echo ignored' }
        },
        outcome: 'completed',
        result: { content: 'ignored', data: { stdout: 'ignored' } }
      },
      {
        type: 'tool_result',
        id: 'observation-generic',
        source: { callId: 'source-generic', toolName: 'custom_tool', input: {} },
        outcome: 'completed',
        result: { content: 'ignored', data: { value: 'ignored' } }
      },
      {
        type: 'value',
        id: 'observation-value',
        source: patchObservation.source,
        outcome: 'completed',
        result: patchObservation.result
      }
    ];
    const nestedBase = {
      timestamp: '2026-10-02T00:00:00.000Z',
      sessionId: 'observation-session',
      executionId: 'execution-observations',
      turnId: 'turn-observations'
    };
    const items = codeModeEvents('run_code', 'outer-code-exec', 'completed', observations).flatMap(
      (event) => normalizer.normalize(event)
    );
    expect(items.find((item) => item.itemId === 'mar-agent-tool:source-patch')).toMatchObject({
      kind: 'file_change',
      status: 'COMPLETED',
      payload: { changes: [{ path: 'note.txt', change: 'ADDED', additions: 1, deletions: 0 }] }
    });
    expect(items.some((item) => item.kind === 'todo_list')).toBe(false);
    expect(items.some((item) => item.itemId === 'mar-agent-todo-list:source-todo-write')).toBe(
      false
    );
    expect(
      items.some((item) => item.itemId === 'mar-agent-todo-list:source-todo-read-no-data')
    ).toBe(false);
    expect(items.find((item) => item.itemId === 'mar-agent-tool:source-agent-start')).toMatchObject(
      {
        kind: 'tool_call',
        status: 'COMPLETED',
        payload: {
          subagentOperation: 'START',
          subagentId: 'agent-1',
          title: 'Inspect parser',
          subagentModelName: 'Explore model'
        }
      }
    );
    expect(items.find((item) => item.itemId === 'mar-agent-tool:outer-code-exec')).toMatchObject({
      kind: 'command_execution'
    });
    expect(items.some((item) => item.itemId === 'mar-agent-tool:source-exec')).toBe(false);
    expect(items.some((item) => item.itemId === 'mar-agent-tool:source-generic')).toBe(false);
    expect(items.filter((item) => item.kind === 'file_change')).toHaveLength(1);
    expect(
      normalizer.normalize({
        ...nestedBase,
        eventId: 'native-todo-update',
        sequence: 3,
        type: 'todo.updated',
        revision: 1,
        items: [{ id: 'todo-1', step: 'Verify', status: 'pending' }]
      })
    ).toMatchObject([
      {
        itemId: 'mar-agent-todo-list:native-todo-update',
        kind: 'todo_list',
        payload: { items: [{ id: 'todo-1', text: 'Verify', status: 'PENDING' }] }
      }
    ]);
  });

  it.each(['completed', 'failed'] as const)(
    'projects a nested patch before its cell returns and preserves the native %s result on replay',
    (status) => {
      const normalizer = new MarAgentConversationNormalizer();
      const source = { callId: 'nested-patch', toolName: 'apply_patch', input: { input: 'patch' } };
      const data = {
        files: [{ path: 'note.txt', operation: 'added' as const, addedLines: 1, deletedLines: 0 }],
        totals: { files: 1, addedLines: 1, deletedLines: 0 }
      };
      const result = { content: 'Patch result', data };
      const [start, end] = codeModeEvents('run_code', 'cell', status, [], {
        calls: [{ ...source, status, result }]
      });
      const identity = {
        sessionId: start.sessionId,
        executionId: start.executionId,
        turnId: start.turnId!,
        timestamp: start.timestamp,
        parentCallId: 'cell',
        toolName: source.toolName,
        callId: source.callId
      };
      const started: AgentEvent = {
        ...identity,
        eventId: 'patch-start',
        sequence: 2,
        type: 'tool.started',
        input: source.input
      };
      const terminal: AgentEvent = {
        ...identity,
        eventId: 'patch-end',
        sequence: 3,
        ...(status === 'completed'
          ? ({ type: 'tool.completed', summary: result.content, data } as const)
          : {
              type: 'tool.failed' as const,
              code: 'MAR_AGENT_PATCH_PARTIAL',
              data: { ...data, failedFile: 'other.txt', pendingFiles: [] }
            })
      };
      normalizer.normalize(start);
      const card = { itemId: 'mar-agent-tool:nested-patch', kind: 'file_change', merge: true };
      expect(normalizer.normalize(started)).toMatchObject([
        { ...card, status: 'IN_PROGRESS', payload: { changes: [] } }
      ]);
      const completed = normalizer.normalize(terminal);
      expect(completed).toMatchObject([
        {
          ...card,
          status: status === 'completed' ? 'COMPLETED' : 'FAILED',
          payload: { changes: [{ path: 'note.txt', change: 'ADDED', additions: 1, deletions: 0 }] }
        }
      ]);
      expect(completed[0]).not.toHaveProperty('parentItemId');
      // A partial history window can contain the structured result without the original input.
      expect(new MarAgentConversationNormalizer().normalize(terminal)).toEqual(completed);
      const outer = { ...end, sequence: 4 };
      const replay = codeModeEvents(
        'run_code_wait',
        'wait',
        'completed',
        [{ type: 'tool_result', id: 'observed-patch', source, outcome: status, result }],
        { cached: true }
      );
      for (const event of [outer, ...replay])
        expect(normalizer.normalize(event).some((item) => item.kind === 'file_change')).toBe(false);

      const history = projectMarAgentHistory(
        { id: 'node-session', runner: 'mar-agent' } as NodeAgentSession,
        [start, started, terminal, outer].map((event) => ({
          kind: 'event',
          sequence: event.sequence,
          event
        }))
      )
        .flatMap((turn) => turn.items)
        .filter((item) => item.kind === 'file_change');
      expect(history).toMatchObject([
        { id: card.itemId, status: completed[0]!.status, payload: completed[0]!.payload }
      ]);
    }
  );

  it('settles a retained patch from a later wait when its native stream ended after start', () => {
    const normalizer = new MarAgentConversationNormalizer();
    const source = { callId: 'retained-patch', toolName: 'apply_patch', input: { input: 'patch' } };
    const [start, yielded] = codeModeEvents('run_code', 'cell', 'completed', []);
    normalizer.normalize(start);
    const patchStart: AgentEvent = {
      ...source,
      type: 'tool.started',
      parentCallId: 'cell',
      eventId: 'patch-start',
      sequence: 2,
      turnId: start.turnId!,
      sessionId: start.sessionId,
      executionId: start.executionId,
      timestamp: start.timestamp
    };
    const [pending] = normalizer.normalize(patchStart);
    expect(pending?.status).toBe('IN_PROGRESS');
    if (yielded.type !== 'tool.completed') throw new Error('Expected a yielded cell');
    const running: AgentEvent = {
      ...yielded,
      sequence: 3,
      data: { cellId: 'code-cell', status: 'running' }
    };
    normalizer.normalize(running);
    const calls = [
      {
        ...source,
        status: 'completed',
        result: {
          content: '',
          data: {
            files: [{ path: 'background.txt', operation: 'added', addedLines: 1, deletedLines: 0 }],
            totals: { files: 1, addedLines: 1, deletedLines: 0 }
          }
        }
      }
    ];
    const collect = (callId: string, cached: boolean) =>
      codeModeEvents('run_code_wait', callId, 'completed', [], { calls, cached })
        .flatMap((event) => normalizer.normalize(event))
        .filter((item) => item.kind === 'file_change');
    expect(collect('later-wait', false)).toMatchObject([
      {
        itemId: pending!.itemId,
        status: 'COMPLETED',
        payload: { changes: [{ path: 'background.txt', change: 'ADDED' }] }
      }
    ]);
    expect(collect('cached-wait', true)).toEqual([]);
    const wait = codeModeEvents('run_code_wait', 'later-wait', 'completed', [], { calls });
    const history = projectMarAgentHistory(
      { id: 'node-session', runner: 'mar-agent' } as NodeAgentSession,
      [start, patchStart, running, ...wait].map((event, sequence) => ({
        kind: 'event',
        sequence,
        event
      }))
    );
    expect(
      history.flatMap((turn) => turn.items).filter((item) => item.kind === 'file_change')
    ).toMatchObject([{ id: pending!.itemId, turnId: start.turnId, status: 'COMPLETED' }]);
  });

  it('recovers the applied files from a failed patch ledger without a success result', () => {
    const call = {
      callId: 'partial',
      toolName: 'apply_patch',
      input: { input: 'patch' },
      status: 'failed',
      error: { code: 'MAR_AGENT_PATCH_PARTIAL', message: 'A later file failed.' },
      resultExtensions: [
        {
          type: 'file_changes',
          version: 1,
          entries: [
            {
              changeId: 'c10a59dd-680f-46f6-9b75-31bfbd520506',
              path: 'applied.txt',
              change: 'added',
              additions: 1,
              deletions: 0,
              diff: { status: 'unavailable', reason: 'limit-exceeded' }
            }
          ]
        }
      ]
    };
    const normalizer = new MarAgentConversationNormalizer();
    const results = ['wait', 'replay']
      .flatMap((id) =>
        codeModeEvents('run_code_wait', id, 'failed', [], {
          calls: [call],
          cached: id === 'replay'
        })
      )
      .flatMap((event) => normalizer.normalize(event))
      .filter((item) => item.kind === 'file_change');
    expect(results).toMatchObject([
      {
        itemId: 'mar-agent-tool:partial',
        status: 'FAILED',
        payload: { changes: [{ path: 'applied.txt', change: 'ADDED' }] }
      }
    ]);
  });

  it('projects Code Exec waits as individual command items with their real invocation details', () => {
    const normalizer = new MarAgentConversationNormalizer();
    const poll = codeModeEvents('run_code_wait', 'wait-poll', 'completed', [], {
      input: { action: 'poll', cellId: 'cell-1', yieldMs: 0 }
    });
    const cancel = codeModeEvents('run_code_wait', 'wait-cancel', 'completed', [], {
      input: { action: 'cancel', cellId: 'cell-2' }
    });
    const failed = codeModeEvents('run_code_wait', 'wait-failed', 'failed', [], {
      input: { action: 'poll', cellId: 'cell-3', yieldMs: 100 }
    });
    const failedCancel = codeModeEvents('run_code_wait', 'cancel-failed', 'failed', [], {
      input: { action: 'cancel', cellId: 'cell-4' }
    });
    const events = [...poll, ...cancel, ...failed, ...failedCancel];
    const items = events.flatMap((event) => normalizer.normalize(event));

    expect(items.map((item) => [item.itemId, item.kind, item.status])).toEqual([
      ['mar-agent-tool:wait-poll', 'command_execution', 'IN_PROGRESS'],
      ['mar-agent-tool:wait-poll', 'command_execution', 'COMPLETED'],
      ['mar-agent-tool:wait-cancel', 'command_execution', 'IN_PROGRESS'],
      ['mar-agent-tool:wait-cancel', 'command_execution', 'COMPLETED'],
      ['mar-agent-tool:wait-failed', 'command_execution', 'IN_PROGRESS'],
      ['mar-agent-tool:wait-failed', 'command_execution', 'FAILED'],
      ['mar-agent-tool:cancel-failed', 'command_execution', 'IN_PROGRESS'],
      ['mar-agent-tool:cancel-failed', 'command_execution', 'FAILED']
    ]);
    for (const [index, action] of [
      'poll',
      'poll',
      'cancel',
      'cancel',
      'poll',
      'poll',
      'cancel',
      'cancel'
    ].entries()) {
      expect(items[index]).toMatchObject({
        payload: { command: '', toolPresentation: { execution: { kind: 'CONTROL', action } } }
      });
    }
    for (const index of [1, 3])
      expect(items[index]?.payload.output).toEqual({ blocks: [{ channel: 'TEXT', text: '' }] });
    for (const index of [5, 7])
      expect(items[index]?.payload.toolPresentation).toMatchObject({
        execution: { error: { message: 'Code cell failed.' } }
      });

    const historical = projectMarAgentHistory(
      { id: 'node-session', runner: 'mar-agent' } as NodeAgentSession,
      events.map((event) => ({ kind: 'event' as const, sequence: event.sequence, event }))
    );
    const latestById = new Map(items.map((item) => [item.itemId, item]));
    for (const item of latestById.values()) {
      const historicalItem = historical
        .flatMap((turn) => turn.items)
        .find((candidate) => candidate.id === item.itemId);
      expect(historicalItem).toMatchObject({
        kind: item.kind,
        status: item.status,
        payload: item.payload
      });
    }

    const ordinaryTool = normalizer.normalize({
      eventId: 'skill-started',
      sequence: 1,
      timestamp: '2026-10-02T00:00:00.000Z',
      sessionId: 'skill-session',
      executionId: 'skill-execution',
      turnId: 'skill-turn',
      type: 'tool.started',
      toolName: 'skill',
      callId: 'skill-call',
      input: { name: 'playwright-cli' }
    });
    expect(ordinaryTool).toMatchObject([{ kind: 'tool_call', payload: { toolName: 'skill' } }]);

    const code = codeModeEvents('run_code', 'code-run', 'completed', [])[0];
    expect(normalizer.normalize(code!)).toMatchObject([
      {
        kind: 'command_execution',
        payload: { command: 'await tools.run_command({ command: "verify" });' }
      }
    ]);
  });

  it('skips malformed observations, projects failed patch results, and deduplicates cached replays', () => {
    const normalizer = new MarAgentConversationNormalizer();
    const patchInput = {
      patch: '*** Begin Patch\n*** Update File: note.txt\n@@\n-old\n+new\n*** End Patch'
    };
    const malformed = [
      {
        type: 'tool_result',
        id: '',
        source: { callId: 'replayed-patch', toolName: 'apply_patch', input: patchInput },
        outcome: 'completed',
        result: {
          content: 'ignored',
          data: { files: [], totals: { files: 0, addedLines: 0, deletedLines: 0 } }
        }
      },
      {
        type: 'tool_result',
        id: 'missing-input',
        source: { callId: 'missing-input-call', toolName: 'apply_patch' },
        outcome: 'completed',
        result: {
          content: 'ignored',
          data: { files: [], totals: { files: 0, addedLines: 0, deletedLines: 0 } }
        }
      },
      {
        type: 'tool_result',
        id: 'malformed-data',
        source: { callId: 'malformed-data-call', toolName: 'apply_patch', input: patchInput },
        outcome: 'completed',
        result: { content: 'ignored', data: { files: [{ path: 7 }], totals: {} } }
      },
      {
        type: 'tool_result',
        id: 'malformed-content',
        source: { callId: 'malformed-content-call', toolName: 'apply_patch', input: patchInput },
        outcome: 'completed',
        result: {
          content: 7,
          data: { files: [], totals: { files: 0, addedLines: 0, deletedLines: 0 } }
        }
      }
    ];
    const malformedItems = codeModeEvents(
      'run_code',
      'outer-malformed',
      'completed',
      malformed
    ).flatMap((event) => normalizer.normalize(event));
    expect(malformedItems.some((item) => item.kind === 'file_change')).toBe(false);

    const partial = {
      type: 'tool_result',
      id: 'observation-partial-patch',
      source: { callId: 'replayed-patch', toolName: 'apply_patch', input: patchInput },
      outcome: 'failed',
      result: {
        content: 'Patch failed after changing the file.',
        data: {
          files: [{ path: 'note.txt', operation: 'modified', addedLines: 1, deletedLines: 1 }],
          totals: { files: 1, addedLines: 1, deletedLines: 1 }
        }
      }
    };
    const partialItems = codeModeEvents('run_code', 'outer-failed', 'failed', [partial]).flatMap(
      (event) => normalizer.normalize(event)
    );
    expect(
      partialItems.find((item) => item.itemId === 'mar-agent-tool:replayed-patch')
    ).toMatchObject({
      kind: 'file_change',
      status: 'FAILED',
      payload: { changes: [{ path: 'note.txt', change: 'MODIFIED', additions: 1, deletions: 1 }] }
    });

    const cachedItems = codeModeEvents(
      'run_code_wait',
      'outer-cached',
      'completed',
      [
        { ...partial, id: 'observation-new-id-same-call' },
        {
          ...partial,
          id: 'observation-partial-patch',
          source: { ...partial.source, callId: 'new-source-call' }
        }
      ],
      { cached: true }
    ).flatMap((event) => normalizer.normalize(event));
    expect(cachedItems.some((item) => item.kind === 'file_change')).toBe(false);
  });

  it('projects a native MAR plan event as a plan card', () => {
    const normalizer = new MarAgentConversationNormalizer();

    expect(
      normalizer.normalize({
        type: 'plan.completed',
        eventId: 'event-plan',
        sequence: 1,
        timestamp: '2026-01-01T00:00:00.000Z',
        sessionId: 'session',
        executionId: 'execution',
        turnId: 'turn',
        itemId: 'answer',
        text: '1. Inspect\n2. Implement\n3. Verify'
      })
    ).toEqual([
      {
        itemId: 'mar-agent-message:answer',
        kind: 'plan',
        status: 'COMPLETED',
        payload: { explanation: '1. Inspect\n2. Implement\n3. Verify', steps: [] }
      }
    ]);
  });

  it.each(['calls', 'observations'] as const)(
    'keeps Code Mode file changes independent of outer cells in live and historical %s',
    (source) => {
      const events = [1, 2]
        .flatMap((index) => {
          const call = {
            callId: `patch-${index}`,
            toolName: 'apply_patch',
            input:
              '*** Begin Patch\n*** Update File: shared.ts\n@@\n-before\n+after\n*** End Patch',
            status: 'completed',
            result: {
              content: 'Patch applied.',
              data: {
                files: [
                  { path: 'shared.ts', operation: 'modified', addedLines: 1, deletedLines: 1 }
                ],
                totals: { files: 1, addedLines: 1, deletedLines: 1 }
              }
            }
          };
          const observation = {
            type: 'tool_result',
            id: `observation-${index}`,
            source: { callId: call.callId, toolName: call.toolName, input: call.input },
            outcome: 'completed',
            result: call.result
          };
          return codeModeEvents(
            index === 1 ? 'run_code' : 'run_code_wait',
            `outer-${index}`,
            'completed',
            source === 'observations' ? [observation] : [],
            { executionId: 'execution', ...(source === 'calls' ? { calls: [call] } : {}) }
          );
        })
        .map((event, index) => ({ ...event, turnId: 'turn', sequence: index + 1 }));
      const normalizer = new MarAgentConversationNormalizer();
      const live = events
        .flatMap((event) => normalizer.normalize(event))
        .filter((item) => item.kind === 'file_change');
      expect(live.map((item) => item.itemId)).toEqual([
        'mar-agent-tool:patch-1',
        'mar-agent-tool:patch-2'
      ]);
      for (const item of live) {
        expect(item).not.toHaveProperty('parentItemId');
        expect(item.payload).toMatchObject({
          changes: [{ path: 'shared.ts', change: 'MODIFIED' }]
        });
      }
      const project = (projectionEvents: readonly AgentEvent[]) =>
        projectMarAgentHistory({ id: 'node-session', runner: 'mar-agent' } as NodeAgentSession, [
          {
            kind: 'user',
            sequence: 0,
            timestamp: events[0]!.timestamp,
            sessionId: 'session',
            executionId: 'execution',
            turnId: 'turn',
            text: 'Update shared.ts twice.'
          },
          ...projectionEvents.map((event) => ({
            kind: 'event' as const,
            sequence: event.sequence,
            event
          }))
        ]).map(projectConversationWorkProcesses);
      const historical = project(events)
        .flatMap((turn) => turn.items)
        .filter((item) => item.kind === 'file_change');
      expect(historical.map((item) => item.id)).toEqual(live.map((item) => item.itemId));
      expect(historical.map((item) => item.parentItemId)).toEqual([null, null]);
      expect(historical.map((item) => item.payload)).toEqual(live.map((item) => item.payload));
      expect(historical[0]!.processGroup?.id).toBeDefined();
      expect(historical[1]!.processGroup?.id).toBe(historical[0]!.processGroup?.id);

      const boundary: AgentEvent = {
        type: 'message.completed',
        eventId: 'public-boundary',
        sequence: 4,
        timestamp: events[0]!.timestamp,
        sessionId: 'session',
        executionId: 'execution',
        turnId: 'turn',
        itemId: 'public-boundary',
        phase: 'commentary',
        modelId: 'test-model',
        modelName: 'Test Model',
        text: 'Continue with the next edit.'
      };
      const acrossBoundary = project(
        [...events.slice(0, 3), boundary, ...events.slice(3)].map((event, index) => ({
          ...event,
          sequence: index + 1
        }))
      )
        .flatMap((turn) => turn.items)
        .filter((item) => item.kind === 'file_change');
      expect(acrossBoundary.map((item) => item.id)).toEqual(historical.map((item) => item.id));
      expect(acrossBoundary[0]!.processGroup?.id).toBe(historical[0]!.processGroup?.id);
      expect(acrossBoundary[1]!.processGroup?.id).toBeDefined();
      expect(acrossBoundary[1]!.processGroup?.id).not.toBe(acrossBoundary[0]!.processGroup?.id);
    }
  );

  it('prefers personalized Code Mode calls and deduplicates them against observations', () => {
    const normalizer = new MarAgentConversationNormalizer();
    const patchInput = '*** Begin Patch\n*** Add File: ledger.txt\n+ledger\n*** End Patch';
    const patchData = {
      files: [{ path: 'ledger.txt', operation: 'added', addedLines: 1, deletedLines: 0 }],
      totals: { files: 1, addedLines: 1, deletedLines: 0 }
    };
    const patchCall = {
      callId: 'ledger-patch',
      toolName: 'apply_patch',
      input: patchInput,
      status: 'completed',
      result: { content: 'Patch applied.', data: patchData }
    };
    const todoCall = {
      callId: 'ledger-todo-read',
      toolName: 'todo_read',
      input: {},
      status: 'completed',
      result: {
        content: 'Todo read.',
        data: {
          revision: 3,
          items: [{ id: 'ledger-todo', step: 'Verify ledger path', status: 'pending' }]
        }
      }
    };
    const subagentCall = {
      callId: 'ledger-subagent',
      toolName: 'agent_start',
      input: { description: 'Review ledger', prompt: 'Review the call ledger.', role: 'review' },
      status: 'completed',
      result: {
        content: 'Subagent started.',
        data: {
          agentId: 'ledger-agent',
          description: 'Review ledger',
          status: 'running'
        }
      }
    };
    const calls = [
      patchCall,
      todoCall,
      subagentCall,
      {
        callId: 'ledger-running',
        toolName: 'apply_patch',
        input: patchInput,
        status: 'running',
        result: { content: 'Still running.', data: patchData }
      },
      {
        callId: 'ledger-malformed',
        toolName: 'apply_patch',
        input: patchInput,
        status: 'completed',
        result: { data: patchData }
      },
      {
        callId: 'ledger-exec',
        toolName: 'run_command',
        input: { command: 'echo ignored' },
        status: 'completed',
        result: { content: 'ignored', data: { stdout: 'ignored' } }
      },
      {
        callId: 'ledger-generic',
        toolName: 'custom_tool',
        input: {},
        status: 'completed',
        result: { content: 'ignored', data: { value: 'ignored' } }
      }
    ];
    const items = codeModeEvents('run_code', 'outer-ledger', 'completed', [], {
      calls,
      omitObservations: true
    }).flatMap((event) => normalizer.normalize(event));

    expect(items.find((item) => item.itemId === 'mar-agent-tool:ledger-patch')).toMatchObject({
      kind: 'file_change',
      status: 'COMPLETED',
      payload: { changes: [{ path: 'ledger.txt', change: 'ADDED', additions: 1, deletions: 0 }] }
    });
    expect(items.some((item) => item.kind === 'todo_list')).toBe(false);
    expect(items.find((item) => item.itemId === 'mar-agent-tool:ledger-subagent')).toMatchObject({
      kind: 'tool_call',
      status: 'COMPLETED',
      payload: { subagentOperation: 'START', subagentId: 'ledger-agent' }
    });
    for (const item of items.filter((item) =>
      ['mar-agent-tool:ledger-patch', 'mar-agent-tool:ledger-subagent'].includes(item.itemId)
    ))
      expect(item).not.toHaveProperty('parentItemId');
    expect(
      items.some((item) =>
        [
          'mar-agent-tool:ledger-running',
          'mar-agent-tool:ledger-malformed',
          'mar-agent-tool:ledger-exec',
          'mar-agent-tool:ledger-generic'
        ].includes(item.itemId)
      )
    ).toBe(false);
    expect(items.filter((item) => item.kind === 'file_change')).toHaveLength(1);

    const duplicateObservation = {
      type: 'tool_result',
      id: 'ledger-observation',
      source: { callId: 'ledger-patch', toolName: 'apply_patch', input: patchInput },
      outcome: 'completed',
      result: {
        content: 'Different projection must not replace the ledger call.',
        data: {
          files: [{ path: 'observation.txt', operation: 'added', addedLines: 1, deletedLines: 0 }],
          totals: { files: 1, addedLines: 1, deletedLines: 0 }
        }
      }
    };
    const replayItems = codeModeEvents(
      'run_code_wait',
      'outer-ledger-replay',
      'completed',
      [duplicateObservation],
      { cached: true }
    ).flatMap((event) => normalizer.normalize(event));
    expect(replayItems.some((item) => item.kind === 'file_change')).toBe(false);

    const precedenceNormalizer = new MarAgentConversationNormalizer();
    const precedenceObservation = {
      ...duplicateObservation,
      id: 'precedence-observation',
      source: { ...duplicateObservation.source, callId: 'precedence-call' }
    };
    const precedenceCall = {
      ...patchCall,
      callId: 'precedence-call',
      result: {
        content: 'Ledger source wins.',
        data: {
          files: [{ path: 'calls-ledger.txt', operation: 'added', addedLines: 1, deletedLines: 0 }],
          totals: { files: 1, addedLines: 1, deletedLines: 0 }
        }
      }
    };
    const precedenceItems = codeModeEvents(
      'run_code',
      'outer-precedence',
      'completed',
      [precedenceObservation],
      { calls: [precedenceCall] }
    ).flatMap((event) => precedenceNormalizer.normalize(event));
    expect(precedenceItems.find((item) => item.kind === 'file_change')).toMatchObject({
      payload: { changes: [{ path: 'calls-ledger.txt' }] }
    });

    const malformedNormalizer = new MarAgentConversationNormalizer();
    const malformedCallsItems = codeModeEvents(
      'run_code',
      'outer-malformed-calls',
      'completed',
      [precedenceObservation],
      { calls: [null] }
    ).flatMap((event) => malformedNormalizer.normalize(event));
    expect(malformedCallsItems.some((item) => item.kind === 'file_change')).toBe(false);

    const failedCall = {
      ...patchCall,
      callId: 'ledger-partial-failure',
      status: 'failed',
      result: {
        content: 'Patch failed after changing a file.',
        data: {
          files: [{ path: 'partial.txt', operation: 'modified', addedLines: 1, deletedLines: 1 }],
          totals: { files: 1, addedLines: 1, deletedLines: 1 }
        }
      }
    };
    const failedItems = codeModeEvents('run_code', 'outer-ledger-failed', 'failed', [], {
      calls: [failedCall],
      omitObservations: true
    }).flatMap((event) => normalizer.normalize(event));
    expect(
      failedItems.find((item) => item.itemId === 'mar-agent-tool:ledger-partial-failure')
    ).toMatchObject({
      kind: 'file_change',
      status: 'FAILED',
      payload: { changes: [{ path: 'partial.txt', change: 'MODIFIED' }] }
    });
  });

  it('classifies SDK Catalog history as the Runner official source', async () => {
    const runner = new MarAgentRunner();
    await expect(
      runner.readConversationHistory({
        official: async () => ({ turns: [], nextCursor: null })
      })
    ).resolves.toEqual({ turns: [], nextCursor: null, source: 'official' });
  });

  it('isolates corrupt legacy title previews without hiding healthy discovered Sessions', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-agent-runner-title-corrupt-'));
    try {
      const store = await JsonlSessionStore.open(home);
      const corrupt = await store.createSession({ workspace: '/workspace' });
      const healthy = await store.createSession({ workspace: '/workspace' });
      try {
        for (const session of [corrupt, healthy]) {
          await store.append(session.id, {
            type: 'execution.header',
            executionId: 'execution',
            turnId: 'turn',
            payload: { modelId: 'model', reasoningEffort: 'low' }
          });
          await store.append(session.id, {
            type: 'turn.user',
            executionId: 'execution',
            turnId: 'turn',
            payload: { prompt: 'First user message' }
          });
        }
      } finally {
        await store.close();
      }
      const indexPath = join(home, '.mar', 'agent', 'sessions', 'index.json');
      const index = JSON.parse(await readFile(indexPath, 'utf8'));
      for (const meta of index.sessions) {
        delete meta.resume.firstUserMessageIndexed;
        delete meta.resume.firstUserMessagePreview;
      }
      await writeFile(indexPath, JSON.stringify(index));
      const corruptPath = join(
        await activeSessionDirectory(home, corrupt.id),
        'events-000001.jsonl'
      );
      await writeFile(corruptPath, '{invalid}\n' + (await readFile(corruptPath, 'utf8')));
      const runner = new MarAgentRunner(home);
      const discovered = await runner.discoverSessions(
        {
          workspaces: [],
          createProjection: (input) =>
            ({
              id: input.externalSessionId,
              runnerTitle: input.title
            }) as NodeAgentSession
        },
        { id: 'workspace', path: '/workspace', kind: 'DIRECTORY', gitSummary: null }
      );
      expect(discovered).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: healthy.id, runnerTitle: 'First user message' }),
          expect.objectContaining({ id: corrupt.id, runnerTitle: 'New session' })
        ])
      );
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it('removes all MAR members through one real Core maintenance transaction', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-agent-runner-tree-home-'));
    try {
      const store = await JsonlSessionStore.open(home);
      const first = await store.createSession({ workspace: '/workspace' });
      const second = await store.createSession({ workspace: '/workspace' });
      await store.close();
      const runner = new MarAgentRunner(home);
      const release = vi.fn(async () => undefined);
      const invalidate = vi.fn();
      runner.setSessionResourceReleaser(release);
      runner.setWebSessionInvalidator(invalidate);
      const members = [first, second].map(
        ({ id }) => ({ id, runner: 'mar-agent', externalSessionId: id }) as NodeAgentSession
      );
      await expect(
        runner.removeNativeMembers([
          ...members,
          { id: 'missing', runner: 'mar-agent', externalSessionId: 'missing' } as NodeAgentSession
        ])
      ).rejects.toThrow();
      expect(invalidate).not.toHaveBeenCalled();
      let catalog = await openAgentSessionCatalog({ homeDirectory: home });
      try {
        expect((await catalog.list({ limit: 20 })).sessions.map((item) => item.id)).toEqual(
          expect.arrayContaining([first.id, second.id])
        );
      } finally {
        await catalog.close();
      }
      await runner.removeNativeMembers(members);
      expect(release).toHaveBeenCalledWith(first.id);
      expect(release).toHaveBeenCalledWith(second.id);
      expect(invalidate.mock.calls.map(([id]) => id)).toEqual(
        expect.arrayContaining([first.id, second.id])
      );
      catalog = await openAgentSessionCatalog({ homeDirectory: home });
      try {
        expect((await catalog.list({ limit: 20 })).sessions).toEqual([]);
      } finally {
        await catalog.close();
      }
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it('clears a native MAR Agent session after releasing its warm resources', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-agent-runner-clear-home-'));
    try {
      const store = await JsonlSessionStore.open(home);
      const native = await store.createSession({ title: 'Kept', workspace: '/workspace' });
      await store.append(native.id, {
        type: 'turn.user',
        payload: { prompt: 'clear this' },
        executionId: 'execution',
        turnId: 'turn'
      });
      await store.close();
      const runner = new MarAgentRunner(home);
      const releaseSessionResources = vi.fn(async () => undefined);
      const invalidate = vi.fn();
      runner.setSessionResourceReleaser(releaseSessionResources);
      runner.setWebSessionInvalidator(invalidate);

      await expect(
        runner.clearNative({
          id: 'projection',
          runner: 'mar-agent',
          externalSessionId: native.id
        } as NodeAgentSession)
      ).resolves.toBeTypeOf('number');
      expect(releaseSessionResources).toHaveBeenCalledWith(native.id);
      expect(invalidate).toHaveBeenCalledExactlyOnceWith(native.id);

      const reopened = await JsonlSessionStore.open(home);
      await expect(reopened.read(native.id)).resolves.toHaveLength(1);
      await reopened.close();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it('projects persisted user images as controlled references and reads pixels on demand', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-agent-runner-input-image-home-'));
    const attachments = new RunAttachmentService(() => []);
    try {
      const imageBase64 = Buffer.from('runner-image').toString('base64');
      const store = await JsonlSessionStore.open(home);
      const native = await store.createSession({ title: 'Image', workspace: '/workspace' });
      const images = await store.persistInputImages(native.id, [
        { name: 'diagram.png', mimeType: 'image/png', dataBase64: imageBase64 }
      ]);
      await store.append(native.id, {
        type: 'turn.user',
        payload: {
          prompt: 'inspect',
          images: [{ name: 'legacy.png', mimeType: 'image/png', byteSize: 3 }, ...images]
        },
        executionId: 'execution',
        turnId: 'turn'
      });
      await store.close();
      const session = {
        id: native.id,
        runner: 'mar-agent',
        externalSessionId: native.id,
        cwd: '/workspace',
        modelId: null,
        effort: null,
        access: null
      } as NodeAgentSession;
      const runner = new MarAgentRunner(home);
      runner.setGeneratedImageRegistrar((registeredSession, input) =>
        attachments.registerNative(registeredSession, input)
      );

      const page = await runner.readOfficialConversation(session, {});

      expect(page?.turns[0]?.items[0]?.payload).toMatchObject({
        text: 'inspect',
        attachments: [
          {
            name: 'legacy.png',
            mime: 'image/png',
            byteSize: 3
          },
          {
            name: 'diagram.png',
            mime: 'image/png',
            byteSize: 12,
            runId: `native-history:${native.id}`,
            imageRef: expect.stringMatching(/^reader:/u)
          }
        ]
      });
      expect(page?.turns[0]?.items[0]?.payload).not.toHaveProperty('readable');
      expect(JSON.stringify(page)).not.toContain(imageBase64);
      const registered = (
        page!.turns[0]!.items[0]!.payload as { attachments: { imageRef?: string }[] }
      ).attachments;
      await expect(
        attachments.readNative(`native-history:${native.id}`, registered[1]!.imageRef!)
      ).resolves.toEqual({
        name: 'diagram.png',
        mime: 'image/png',
        dataBase64: imageBase64
      });
    } finally {
      attachments.dispose();
      await rm(home, { recursive: true, force: true });
    }
  });

  it('preserves a user title when an external session resumes as managed', async () => {
    const workspacePath = await realpath(await mkdtemp(join(tmpdir(), 'mar-title-workspace-')));
    const database = new NodeDatabase(':memory:', 'node-mar-agent-title');
    try {
      const workspace = database.saveWorkspace({
        path: workspacePath,
        kind: 'DIRECTORY',
        gitSummary: null
      });
      const connector = new NodeConnector({
        reconnect: false,
        database,
        capabilities: {
          platform: 'linux',
          architecture: 'x64',
          nodeVersion: process.version,
          codex: { available: false },
          claudeCode: { available: false },
          marAgent: { available: true, version: '0.9.16' }
        }
      });
      const external: NodeAgentSession = {
        id: 'mar-agent-session',
        nodeId: 'node-mar-agent-title',
        workspaceId: workspace.id,
        runner: 'mar-agent',
        externalSessionId: 'mar-agent-session',
        nativeControl: 'EXTERNAL',
        cwd: workspace.path,
        modelId: 'coding',
        effort: 'high',
        access: 'full-access',
        customTitle: 'User-edited title',
        runnerTitle: 'Later generated title',
        pinnedAt: null,
        titleSource: 'CUSTOM',
        lastActivityAt: 1,
        createdAt: 1
      };
      const internals = connector as unknown as {
        externalSessionResumeService: {
          resume(session: NodeAgentSession, force?: boolean): Promise<NodeAgentSession | undefined>;
        };
        runtime: {
          setRunnerTitleFromNative(sessionId: string, title: string): NodeAgentSession;
        };
      };

      const resumed = await internals.externalSessionResumeService.resume(external, true);

      expect(resumed).toMatchObject({
        customTitle: 'User-edited title',
        runnerTitle: 'Later generated title',
        titleSource: 'CUSTOM'
      });
      expect(
        internals.runtime.setRunnerTitleFromNative(external.id, 'Another generated title')
      ).toMatchObject({
        customTitle: 'User-edited title',
        runnerTitle: 'Later generated title',
        titleSource: 'CUSTOM'
      });
    } finally {
      database.close();
      await rm(workspacePath, { recursive: true, force: true });
    }
  });

  it('preserves a user title when a metadata projection is promoted as managed', async () => {
    const workspacePath = await realpath(await mkdtemp(join(tmpdir(), 'mar-metadata-workspace-')));
    const database = new NodeDatabase(':memory:', 'node-mar-agent-metadata-title');
    try {
      const workspace = database.saveWorkspace({
        path: workspacePath,
        kind: 'DIRECTORY',
        gitSummary: null
      });
      database.saveNativeSessionMetadata({
        runner: 'mar-agent',
        externalSessionId: 'mar-agent-metadata-session',
        workspaceId: workspace.id,
        customTitle: 'Persisted user title',
        runnerTitle: 'Persisted generated title',
        modelId: 'coding',
        effort: 'high',
        access: 'full-access'
      });
      const connector = new NodeConnector({
        reconnect: false,
        database,
        capabilities: {
          platform: 'linux',
          architecture: 'x64',
          nodeVersion: process.version,
          codex: { available: false },
          claudeCode: { available: false },
          marAgent: { available: true, version: '0.9.16' }
        }
      });
      const internals = connector as unknown as {
        nativeSessionProjectionService: {
          createMetadataProjection(sessionId: string): Promise<NodeAgentSession | undefined>;
        };
        externalSessionResumeService: {
          resume(session: NodeAgentSession, force?: boolean): Promise<NodeAgentSession | undefined>;
        };
      };
      const external: NodeAgentSession = {
        id: 'mar-agent-metadata-session',
        nodeId: 'node-mar-agent-metadata-title',
        workspaceId: workspace.id,
        runner: 'mar-agent',
        externalSessionId: 'mar-agent-metadata-session',
        nativeControl: 'EXTERNAL',
        cwd: workspace.path,
        modelId: 'coding',
        effort: 'high',
        access: 'full-access',
        customTitle: 'Persisted user title',
        runnerTitle: 'Persisted generated title',
        pinnedAt: null,
        titleSource: 'CUSTOM',
        lastActivityAt: 1,
        createdAt: 1
      };

      const projected = await internals.nativeSessionProjectionService.createMetadataProjection(
        external.id
      );
      expect(projected).toMatchObject({
        modelId: 'coding',
        effort: 'high',
        access: 'full-access'
      });
      const resumed = await internals.externalSessionResumeService.resume(external, true);

      expect(resumed).toMatchObject({
        customTitle: 'Persisted user title',
        runnerTitle: 'Persisted generated title',
        titleSource: 'CUSTOM'
      });
    } finally {
      database.close();
      await rm(workspacePath, { recursive: true, force: true });
    }
  });

  it('reads the generated native title for managed-session synchronization', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-agent-runner-title-home-'));
    try {
      const store = await JsonlSessionStore.open(home);
      const native = await store.createSession({ workspace: '/workspace' });
      await store.updateTitle(native.id, 'Generated project title');
      await store.close();
      const runner = new MarAgentRunner(home);

      await expect(
        runner.readManagedRunnerTitle(
          {
            id: native.id,
            runner: 'mar-agent',
            externalSessionId: native.id,
            cwd: '/workspace'
          } as NodeAgentSession,
          native.id
        )
      ).resolves.toBe('Generated project title');
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it('returns unknown when the persisted session catalog cannot be opened', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-agent-runner-invalid-home-'));
    const invalidHome = join(home, 'not-a-directory');
    let runner: MarAgentRunner | undefined;
    let restore = () => {};
    try {
      await writeFile(invalidHome, 'file');
      runner = new MarAgentRunner(invalidHome);
      runner.configureModels([
        {
          id: 'coding',
          name: 'Coding',
          protocol: 'OPENAI_RESPONSES',
          baseUrl: 'https://gateway.example.test',
          modelId: 'provider-coding',
          contextWindowTokens: 200000,
          maxOutputTokens: 16384,
          inputCapabilities: ['TEXT'],
          outputCapabilities: ['TEXT'],
          reasoningEfforts: ['high'],
          hostedWebSearch: false,
          enabled: true,
          sortOrder: 0
        }
      ]);

      const opens = vi.spyOn(RuntimeJsonlSessionStore, 'open');
      restore = () => opens.mockRestore();
      const read = () =>
        runner!.readContextUsage({
          id: 'session',
          nodeId: 'node',
          workspaceId: 'workspace',
          runner: 'mar-agent',
          externalSessionId: 'session',
          nativeControl: 'EXTERNAL',
          cwd: '/workspace',
          modelId: 'coding',
          effort: 'high',
          access: 'full-access',
          customTitle: null,
          runnerTitle: null,
          pinnedAt: null,
          titleSource: 'RUNNER',
          lastActivityAt: 0,
          createdAt: 0
        });
      await expect(read()).resolves.toBeUndefined();
      await expect(read()).resolves.toBeUndefined();
      expect(opens).toHaveBeenCalledTimes(2);
    } finally {
      await runner?.stop();
      restore();
      await rm(home, { recursive: true, force: true });
    }
  });

  it('forwards the installed Compact baseline without using Compact request usage', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-agent-runner-usage-home-'));
    let runner: MarAgentRunner | undefined;
    let restore = () => {};
    try {
      const store = await JsonlSessionStore.open(home);
      const native = await store.createSession({ workspace: '/workspace' });
      await store.append(native.id, {
        type: 'usage.updated',
        payload: {
          type: 'usage.updated',
          eventId: 'usage',
          sequence: 1,
          timestamp: '2026-01-01T00:00:00.000Z',
          sessionId: native.id,
          executionId: 'execution',
          turnId: 'turn',
          inputTokens: 2500,
          contextInputTokens: 12500
        },
        executionId: 'execution',
        turnId: 'turn'
      });
      await store.append(native.id, {
        type: 'usage.updated',
        payload: {
          type: 'usage.updated',
          purpose: 'compact',
          eventId: 'compact-usage',
          sequence: 2,
          timestamp: '2026-01-01T00:00:00.500Z',
          sessionId: native.id,
          executionId: 'execution',
          turnId: 'turn',
          inputTokens: 75_000,
          contextInputTokens: 75_000
        },
        executionId: 'execution',
        turnId: 'turn'
      });
      await store.close();
      runner = new MarAgentRunner(home);
      runner.configureModels([
        {
          id: 'coding',
          name: 'Coding',
          protocol: 'OPENAI_RESPONSES',
          baseUrl: 'https://gateway.example.test',
          modelId: 'provider-coding',
          contextWindowTokens: 200000,
          maxOutputTokens: 16384,
          inputCapabilities: ['TEXT'],
          outputCapabilities: ['TEXT'],
          reasoningEfforts: ['high'],
          hostedWebSearch: false,
          enabled: true,
          sortOrder: 0
        }
      ]);
      const session = {
        id: native.id,
        nodeId: 'node',
        workspaceId: 'workspace',
        runner: 'mar-agent',
        externalSessionId: native.id,
        nativeControl: 'EXTERNAL',
        cwd: '/workspace',
        modelId: 'coding',
        effort: 'high',
        access: 'full-access',
        customTitle: null,
        runnerTitle: null,
        pinnedAt: null,
        titleSource: 'RUNNER',
        lastActivityAt: 0,
        createdAt: 0
      } as const;

      const opens = vi.spyOn(RuntimeJsonlSessionStore, 'open');
      const closes = vi.spyOn(RuntimeJsonlSessionStore.prototype, 'close');
      restore = () => {
        opens.mockRestore();
        closes.mockRestore();
      };
      await expect(runner.readContextUsage(session)).resolves.toEqual({
        model: 'provider-coding',
        usedTokens: 12500,
        maxTokens: 200000,
        gcCount: 0,
        gcReclaimedTokens: 0
      });

      const compacted = await JsonlSessionStore.open(home);
      await compacted.append(native.id, {
        type: 'context.gc.completed',
        payload: {
          generation: 1,
          trigger: { usageSequence: 1, contextInputTokens: 12500, modelId: 'coding' },
          metrics: { reclaimedTokens: 99999 }
        }
      });
      await expect(runner.readContextUsage(session)).resolves.toMatchObject({
        gcCount: 1,
        usedTokens: 12500
      });
      await compacted.append(native.id, {
        type: 'usage.updated',
        payload: {
          type: 'usage.updated',
          eventId: 'post-gc-usage',
          sequence: 2,
          timestamp: '2026-01-01T00:00:00.000Z',
          sessionId: native.id,
          executionId: 'execution',
          inputTokens: 12000,
          contextInputTokens: 12000
        }
      });
      await expect(runner.readContextUsage(session)).resolves.toEqual({
        model: 'provider-coding',
        usedTokens: 12000,
        maxTokens: 200000,
        gcCount: 1,
        gcReclaimedTokens: 500
      });
      await compacted.compact(native.id, {
        executionId: 'execution',
        summary: 'Start a new GC counting window.'
      });
      await compacted.append(native.id, {
        type: 'context.compacted',
        payload: {
          type: 'context.compacted',
          compactionId: 'compact',
          eventId: 'compact',
          sequence: 3,
          timestamp: '2026-01-01T00:00:01.000Z',
          sessionId: native.id,
          executionId: 'execution',
          turnId: 'turn',
          retainedContext: false
        },
        executionId: 'execution',
        turnId: 'turn'
      });
      await compacted.append(native.id, {
        type: 'usage.updated',
        payload: {
          type: 'usage.updated',
          purpose: 'compact',
          eventId: 'compact-usage-after-install',
          sequence: 4,
          timestamp: '2026-01-01T00:00:02.000Z',
          sessionId: native.id,
          executionId: 'execution',
          turnId: 'turn',
          inputTokens: 75_000,
          contextInputTokens: 75_000
        },
        executionId: 'execution',
        turnId: 'turn'
      });
      await compacted.close();

      const estimate = await runner.readContextUsage(session);
      expect(estimate).toEqual({
        model: 'provider-coding',
        usedTokens: expect.any(Number),
        maxTokens: 200000,
        gcCount: 0,
        gcReclaimedTokens: 0
      });
      expect(estimate!.usedTokens).toBeGreaterThan(0);
      expect(estimate!.usedTokens).toBeLessThan(12000);

      // An event-only legacy completion must not reuse an earlier Compact's checkpoint.
      const retained = await JsonlSessionStore.open(home);
      await retained.append(native.id, {
        type: 'context.compacted',
        payload: {
          type: 'context.compacted',
          compactionId: 'compact-with-tail',
          eventId: 'compact-with-tail',
          sequence: 5,
          timestamp: '2026-01-01T00:00:03.000Z',
          sessionId: native.id,
          executionId: 'legacy-execution',
          turnId: 'turn',
          retainedContext: true
        },
        executionId: 'legacy-execution',
        turnId: 'turn'
      });
      await retained.close();
      await expect(runner.readContextUsage(session)).resolves.toBeUndefined();
      expect(opens).toHaveBeenCalledTimes(1);
      expect(closes).not.toHaveBeenCalled();
      await runner.stop();
      expect(closes).toHaveBeenCalledTimes(1);
    } finally {
      await runner?.stop();
      restore();
      await rm(home, { recursive: true, force: true });
    }
  });

  it('publishes only enabled conversation model configurations with direct tool execution', () => {
    const runner = new MarAgentRunner();
    runner.configureModels([
      {
        id: 'coding',
        name: 'Coding',
        protocol: 'ANTHROPIC_MESSAGES',
        baseUrl: 'https://gateway.example.test',
        modelId: 'coding',
        contextWindowTokens: 200000,
        maxOutputTokens: 16384,
        inputCapabilities: ['TEXT'],
        outputCapabilities: ['TEXT'],
        reasoningEfforts: ['high'],
        defaultReasoningEffort: 'high',
        hostedWebSearch: false,
        enabled: true,
        sortOrder: 0
      },
      {
        id: 'without-reasoning',
        name: 'Without reasoning',
        protocol: 'OPENAI_RESPONSES',
        baseUrl: 'https://gateway.example.test',
        modelId: 'without-reasoning',
        contextWindowTokens: 128000,
        maxOutputTokens: 8192,
        inputCapabilities: ['TEXT'],
        outputCapabilities: ['TEXT'],
        reasoningEfforts: [],
        defaultReasoningEffort: 'medium',
        hostedWebSearch: false,
        enabled: true,
        sortOrder: 1
      },
      {
        id: 'auxiliary',
        name: 'Auxiliary',
        conversationModel: false,
        protocol: 'ANTHROPIC_MESSAGES',
        baseUrl: 'https://gateway.example.test',
        modelId: 'auxiliary',
        contextWindowTokens: 200000,
        maxOutputTokens: 16384,
        inputCapabilities: ['TEXT'],
        outputCapabilities: ['TEXT'],
        reasoningEfforts: [],
        defaultReasoningEffort: 'medium',
        hostedWebSearch: false,
        enabled: true,
        sortOrder: 2
      },
      {
        id: 'malformed',
        name: 'Malformed',
        protocol: 'OPENAI_RESPONSES'
      }
    ]);
    const capabilities = unavailableCapabilities();
    const profile = runner.profile(capabilities);
    expect(profile?.models.map((model) => model.id)).toEqual(['coding', 'without-reasoning']);
    expect(profile?.models[1]?.supportedEfforts).toEqual([]);
    expect(profile?.models.map((model) => model.defaultEffort)).toEqual(['high', 'medium']);
    expect(
      runner.supportsConfiguration({
        runner: 'mar-agent',
        modelId: 'without-reasoning',
        effort: '',
        access: 'full-access'
      })
    ).toBe(false);
    expect(
      runner.supportsConfiguration({
        runner: 'mar-agent',
        modelId: 'without-reasoning',
        effort: 'high',
        access: 'full-access'
      })
    ).toBe(false);
    expect(profile?.capabilities).toContain('turn.start');
    expect(profile?.capabilities).not.toContain('goal');
    expect(profile?.commands).toContainEqual(
      expect.objectContaining({ id: 'prune', interaction: 'IMMEDIATE_ACTION' })
    );
    expect(profile?.commands).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'goal',
          runner: 'mar-agent',
          label: '/goal',
          stateLabel: 'Goal',
          description: 'Enter persistent Goal mode.',
          inputHint: '/goal',
          source: 'MAR_RUNTIME',
          interaction: 'TOGGLE',
          available: true,
          reasonCode: null
        })
      ])
    );
    expect(profile?.accessOptions.map((access) => access.id)).toEqual(['auto', 'full-access']);
    expect(runner.defaultConfiguration()).toMatchObject({
      modelId: 'coding',
      effort: 'high',
      access: 'auto'
    });
    expect(
      runner.supportsConfiguration({
        runner: 'mar-agent',
        modelId: 'coding',
        effort: 'high',
        access: 'auto'
      })
    ).toBe(true);
    expect(
      profile?.accessOptions.find((access) => access.id === 'full-access')?.description
    ).toContain('without per-call Agent approval');
    expect(profile?.capabilities).not.toContain('approval');
    expect(() =>
      runner.presentSession(
        {
          id: 'bootstrap',
          nodeId: 'node',
          workspaceId: 'workspace',
          runner: 'mar-agent',
          externalSessionId: null,
          nativeControl: 'MAR_MANAGED',
          cwd: '/workspace',
          modelId: 'coding',
          effort: 'high',
          access: 'full-access',
          customTitle: null,
          runnerTitle: null,
          pinnedAt: null,
          titleSource: 'AUTO',
          lastActivityAt: 0,
          createdAt: 0
        },
        capabilities,
        { hasActiveRun: false, commandStates: [] }
      )
    ).not.toThrow();
    expect(
      runner.presentSession(
        {
          id: 'bootstrap',
          nodeId: 'node',
          workspaceId: 'workspace',
          runner: 'mar-agent',
          externalSessionId: null,
          nativeControl: 'MAR_MANAGED',
          cwd: '/workspace',
          modelId: 'coding',
          effort: 'high',
          access: 'full-access',
          customTitle: null,
          runnerTitle: null,
          pinnedAt: null,
          titleSource: 'AUTO',
          lastActivityAt: 0,
          createdAt: 0
        },
        capabilities,
        { hasActiveRun: false, commandStates: [] }
      ).runtime.capabilities
    ).toEqual(expect.arrayContaining(['turn.start', 'approval.respond', 'user-input.respond']));
  });

  it('filters child model candidates by both usage flags and rechecks current configuration', () => {
    const runner = new MarAgentRunner();
    const base = {
      name: 'Model',
      protocol: 'OPENAI_RESPONSES',
      baseUrl: 'https://example.test',
      modelId: 'model',
      contextWindowTokens: 128000,
      maxOutputTokens: 8192,
      inputCapabilities: ['TEXT'],
      outputCapabilities: ['TEXT'],
      reasoningEfforts: ['high'],
      defaultReasoningEffort: 'high',
      titleGeneration: false,
      codeMode: false,
      hostedWebSearch: false,
      enabled: true,
      sortOrder: 0
    };
    const both = { ...base, id: 'both', conversationModel: true, subagentModel: true };
    const models = [
      { ...base, id: 'neither', conversationModel: false, subagentModel: false },
      { ...base, id: 'conversation', conversationModel: true, subagentModel: false },
      { ...base, id: 'subagent', conversationModel: false, subagentModel: true },
      { ...base, id: 'missing-subagent', conversationModel: true },
      { ...base, id: 'disabled', conversationModel: true, subagentModel: true, enabled: false },
      both
    ];
    runner.configureModels(models);
    const context = runner.prepareExecutionContext({ marAgentModels: models });
    expect(runner.childModels().map((model) => model.id)).toEqual(['both']);
    expect(() => runner.assertChildModel('both', context)).not.toThrow();
    for (const id of ['neither', 'conversation', 'subagent', 'missing-subagent', 'disabled'])
      expect(() => runner.assertChildModel(id, context)).toThrow(
        'MAR_AGENT_SUBAGENT_MODEL_UNAVAILABLE'
      );
    const revoked = runner.prepareExecutionContext({
      marAgentModels: [{ ...both, subagentModel: false }]
    });
    expect(() => runner.assertChildModel('both', revoked)).toThrow(
      'MAR_AGENT_SUBAGENT_MODEL_UNAVAILABLE'
    );
  });

  it('keeps models with unknown catalog hints but rejects sensitive or invalid model entries', () => {
    const runner = new MarAgentRunner();
    const model = {
      id: 'coding',
      name: 'Coding',
      protocol: 'OPENAI_RESPONSES',
      baseUrl: 'https://gateway.example.test',
      modelId: 'coding',
      contextWindowTokens: 200000,
      maxOutputTokens: 16384,
      inputCapabilities: ['TEXT'],
      outputCapabilities: ['TEXT'],
      reasoningEfforts: ['high'],
      hostedWebSearch: false,
      enabled: true,
      sortOrder: 0
    };
    runner.configureModels([
      { ...model, futureDisplayHint: 'preview' },
      { ...model, id: 'invalid', serviceTier: 'invalid' },
      { ...model, id: 'sensitive', credential: { type: 'INLINE_API_KEY', value: 'secret' } }
    ]);

    expect(runner.profile(unavailableCapabilities())?.models.map((entry) => entry.id)).toEqual([
      'coding'
    ]);
  });

  it('normalizes unsupported legacy metadata and rejects unsupported access for new sessions', async () => {
    const workspacePath = await realpath(await mkdtemp(join(tmpdir(), 'mar-access-workspace-')));
    const runner = new MarAgentRunner();
    runner.configureModels([
      {
        id: 'coding',
        name: 'Coding',
        protocol: 'ANTHROPIC_MESSAGES',
        baseUrl: 'https://gateway.example.test',
        modelId: 'coding',
        contextWindowTokens: 200000,
        maxOutputTokens: 16384,
        inputCapabilities: ['TEXT'],
        outputCapabilities: ['TEXT'],
        reasoningEfforts: ['high'],
        defaultReasoningEffort: 'high',
        hostedWebSearch: false,
        enabled: true,
        sortOrder: 0
      }
    ]);
    const updateAgentSessionConfiguration = vi.fn((input) => input);
    const session = {
      id: 'session',
      workspaceId: 'workspace',
      runner: 'mar-agent',
      modelId: 'coding',
      effort: 'high',
      access: 'on-request'
    } as NodeAgentSession;
    const projection = new NativeSessionProjectionService({
      database: () =>
        ({
          getWorkspace: () => ({ id: 'workspace', path: workspacePath }),
          getRunnerDefaults: () => []
        }) as never,
      nodeId: () => 'node',
      runtime: { updateAgentSessionConfiguration } as never,
      runners: { require: () => runner } as never,
      capabilities: () => unavailableCapabilities(),
      commands: {} as never,
      releaseResumeState: vi.fn(),
      present: (value) => value as never
    });

    expect(projection.resumedConfiguration(session).access).toBe('full-access');
    projection.ensureResumedConfiguration(session);
    expect(updateAgentSessionConfiguration).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'session', access: 'full-access' })
    );

    const lifecycle = new SessionLifecycleService({
      database: () =>
        ({
          getWorkspace: () => ({ id: 'workspace', path: workspacePath }),
          getRunnerDefaults: () => [],
          saveRunnerDefaults: vi.fn()
        }) as never,
      runtime: { createAgentSession: vi.fn() } as never,
      runners: { product: () => runner } as never,
      projection,
      identity: { markBootstrap: vi.fn() } as never,
      present: (value) => value,
      emitSession: vi.fn(),
      invalidateWorkspaceSessions: vi.fn(),
      execute: vi.fn(),
      interceptedSessionId: () => undefined
    });

    for (const access of ['on-request']) {
      await expect(
        lifecycle.operations()['session.create']?.({
          workspaceId: 'workspace',
          runner: 'mar-agent',
          cwd: workspacePath,
          modelId: 'coding',
          effort: 'high',
          access
        })
      ).rejects.toThrow('SESSION_INVALID');
    }
    await rm(workspacePath, { recursive: true, force: true });
  });

  it.each(['auto', 'full-access'])(
    'preserves and round-trips MAR Agent %s defaults',
    async (access) => {
      const database = new NodeDatabase(':memory:', 'node-mar-agent-defaults');
      try {
        const configuration = {
          runner: 'mar-agent' as const,
          modelId: 'coding',
          effort: 'medium',
          access
        };
        const other = {
          runner: 'codex' as const,
          modelId: 'codex',
          effort: '',
          access: 'read-only'
        };
        database.saveRunnerDefaults(other);
        database.saveRunnerDefaults(configuration);
        const saveRunnerDefaults = vi.spyOn(database, 'saveRunnerDefaults');
        const service = new RunnerService(
          () => database,
          unavailableCapabilities,
          {
            optional: (name: string) => (name === 'mar-agent' ? new MarAgentRunner() : undefined),
            profiles: () => [],
            refreshProfiles: vi.fn(async () => [])
          } as never,
          {} as never
        );

        for (const waitForRefresh of [true, false]) {
          await expect(
            service.operations()['runner.profiles.list']?.({ waitForRefresh })
          ).resolves.toMatchObject({ defaults: [other, configuration] });
          expect(database.getRunnerDefaults()).toEqual([other, configuration]);
        }
        expect(saveRunnerDefaults).not.toHaveBeenCalled();

        const updated = { ...configuration, modelId: 'updated-model', effort: 'high' };
        expect(service.operations()['runner.defaults.save']?.(updated)).toEqual({
          defaults: updated
        });
        await expect(service.operations()['runner.profiles.list']?.({})).resolves.toMatchObject({
          defaults: [other, updated]
        });
        expect(database.getRunnerDefaults()).toEqual([other, updated]);
        expect(saveRunnerDefaults).toHaveBeenCalledExactlyOnceWith(updated);
      } finally {
        database.close();
      }
    }
  );

  it('normalizes saved defaults and rejects writing unsupported MAR Agent access', async () => {
    const runner = new MarAgentRunner();
    const saved = {
      runner: 'mar-agent' as const,
      modelId: 'coding',
      effort: 'high',
      access: 'on-request'
    };
    const saveRunnerDefaults = vi.fn((configuration) => [configuration]);
    const service = new RunnerService(
      () =>
        ({
          getRunnerDefaults: () => [saved],
          saveRunnerDefaults
        }) as never,
      unavailableCapabilities,
      {
        optional: () => runner,
        profiles: () => [],
        refreshProfiles: vi.fn(async () => [])
      } as never,
      {} as never
    );

    await expect(service.operations()['runner.profiles.list']?.({})).resolves.toMatchObject({
      defaults: [{ runner: 'mar-agent', access: 'full-access' }]
    });
    expect(saveRunnerDefaults).toHaveBeenCalledWith(
      expect.objectContaining({ runner: 'mar-agent', access: 'full-access' })
    );
    for (const access of ['on-request', 'read-only', 'unknown', '']) {
      expect(() => service.operations()['runner.defaults.save']?.({ ...saved, access })).toThrow(
        'RUNNER_DEFAULT_INVALID'
      );
    }
    expect(saveRunnerDefaults).toHaveBeenCalledTimes(1);
  });

  it('returns the cached Runner Profiles without waiting for the background refresh', async () => {
    const refreshProfiles = vi.fn(() => new Promise<never>(() => undefined));
    const profiles = vi.fn(() => [
      {
        runner: 'mar-agent',
        models: [],
        accessOptions: [],
        commands: [],
        capabilities: []
      }
    ]);
    const service = new RunnerService(
      () =>
        ({
          getRunnerDefaults: () => []
        }) as never,
      unavailableCapabilities,
      {
        optional: () => undefined,
        profiles,
        refreshProfiles
      } as never,
      {} as never
    );

    await expect(
      service.operations()['runner.profiles.list']?.({ waitForRefresh: false })
    ).resolves.toMatchObject({
      profiles: [expect.objectContaining({ runner: 'mar-agent' })]
    });
    expect(refreshProfiles).toHaveBeenCalledOnce();
    expect(profiles).toHaveBeenCalledOnce();
  });

  it('advertises Rewind and Rollback for a persisted MAR Agent session', () => {
    const runner = new MarAgentRunner();
    const capabilities = {
      ...unavailableCapabilities(),
      marAgent: { available: true, version: '0.9.23' }
    };

    expect(
      runner.presentSession(
        {
          id: 'native-session',
          nodeId: 'node',
          workspaceId: 'workspace',
          runner: 'mar-agent',
          externalSessionId: 'native-session',
          nativeControl: 'MAR_MANAGED',
          cwd: '/workspace',
          modelId: 'coding',
          effort: 'high',
          access: 'full-access',
          customTitle: null,
          runnerTitle: 'Native',
          pinnedAt: null,
          titleSource: 'RUNNER',
          lastActivityAt: 0,
          createdAt: 0
        },
        capabilities,
        { hasActiveRun: false, commandStates: [] }
      ).runtime.capabilities
    ).toEqual(
      expect.arrayContaining(['session.rewind', 'session.rewind.running', 'session.rollback'])
    );
  });

  it('releases warm resources before rolling back an earlier persisted input in place', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-agent-runner-rollback-home-'));
    try {
      const store = await JsonlSessionStore.open(home);
      const native = await store.createSession({ title: 'Rollback', workspace: '/workspace' });
      await store.append(native.id, {
        type: 'turn.user',
        payload: { prompt: 'keep' },
        executionId: 'execution-1',
        turnId: 'turn-1'
      });
      await store.append(native.id, {
        type: 'message.completed',
        payload: {
          type: 'message.completed',
          eventId: 'message-1',
          sequence: 1,
          timestamp: '2026-09-09T00:00:00.000Z',
          sessionId: native.id,
          executionId: 'execution-1',
          turnId: 'turn-1',
          phase: 'final_answer',
          text: 'kept'
        },
        executionId: 'execution-1',
        turnId: 'turn-1'
      });
      await store.append(native.id, {
        type: 'turn.user',
        payload: { prompt: 'remove' },
        executionId: 'execution-2',
        turnId: 'turn-2'
      });
      await store.append(native.id, {
        type: 'turn.user',
        payload: { prompt: 'remove later input too' },
        executionId: 'execution-3',
        turnId: 'turn-3'
      });
      await store.close();
      const runner = new MarAgentRunner(home);
      const releaseSessionResources = vi.fn(async () => undefined);
      runner.setSessionResourceReleaser(releaseSessionResources);
      const session = {
        id: native.id,
        nodeId: 'node',
        workspaceId: 'workspace',
        runner: 'mar-agent',
        externalSessionId: native.id,
        nativeControl: 'EXTERNAL',
        cwd: '/workspace',
        modelId: null,
        effort: null,
        access: null,
        customTitle: null,
        runnerTitle: 'Rollback',
        pinnedAt: null,
        titleSource: 'RUNNER',
        lastActivityAt: 0,
        createdAt: 0
      } as const;

      const invalidate = vi.fn();
      runner.setWebSessionInvalidator(invalidate);
      const before = (await runner.readOfficialConversation(session, {}))!;
      expect(before.turns.map((turn) => turn.id)).toEqual(['turn-1', 'turn-2', 'turn-3']);
      const readHistory = vi.spyOn(runner, 'readOfficialConversation');
      const target = { turnId: 'turn-2', itemId: 'turn-2:user', boundary: 'turn-1' };
      await expect(
        runner.rollbackUserMessage(session, { ...target, boundary: null })
      ).rejects.toThrow('SESSION_ROLLBACK_TARGET_INVALID');
      expect(invalidate).not.toHaveBeenCalled();
      await expect(runner.rollbackUserMessage(session, target)).resolves.toEqual(
        expect.any(Number)
      );
      await expect(runner.rollbackUserMessage(session, target)).rejects.toThrow(
        'SESSION_ROLLBACK_TARGET_INVALID'
      );
      expect(readHistory).not.toHaveBeenCalled();
      expect(releaseSessionResources).toHaveBeenCalledWith(native.id);
      expect(invalidate).toHaveBeenCalledExactlyOnceWith(native.id);
      await expect(runner.readOfficialConversation(session, {})).resolves.toMatchObject({
        turns: [
          {
            id: 'turn-1',
            items: expect.arrayContaining([expect.objectContaining({ kind: 'user_message' })])
          }
        ]
      });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it.each([false, true])(
    'rolls back before a steered user message (deferred = %s)',
    async (deferred) => {
      const home = await mkdtemp(join(tmpdir(), 'mar-agent-runner-steer-rollback-home-'));
      try {
        const store = await JsonlSessionStore.open(home);
        const native = await store.createSession({
          title: 'Steer rollback',
          workspace: '/workspace'
        });
        for (const [executionId, turnId, prompt, clientMessageId] of [
          ['execution-1', 'turn-1', 'keep previous turn', 'previous-message'],
          ['execution-2a', 'turn-2', 'keep first input', 'first-message'],
          ['execution-2b', 'turn-2', 'remove selected steer', 'steer-message'],
          ['execution-2c', 'turn-2', 'remove later input', 'later-message']
        ] as const) {
          await store.append(native.id, {
            type: 'turn.user',
            payload: {
              prompt,
              clientMessageId,
              ...(deferred && clientMessageId === 'steer-message' ? { deferred } : {})
            },
            executionId,
            turnId
          });
        }
        await store.close();
        const runner = new MarAgentRunner(home);
        const session = {
          id: native.id,
          nodeId: 'node',
          workspaceId: 'workspace',
          runner: 'mar-agent',
          externalSessionId: native.id,
          nativeControl: 'EXTERNAL',
          cwd: '/workspace',
          modelId: null,
          effort: null,
          access: null,
          customTitle: null,
          runnerTitle: 'Steer rollback',
          pinnedAt: null,
          titleSource: 'RUNNER',
          lastActivityAt: 0,
          createdAt: 0
        } as const;

        const before = (await runner.readOfficialConversation(session, {}))!;
        const selected = before.turns[1]!.items.filter((item) => item.kind === 'user_message')[1]!;
        const target = { turnId: 'turn-2', boundary: 'turn-1' };
        await expect(runner.rollbackUserMessage(session, target)).rejects.toThrow(
          'SESSION_ROLLBACK_TARGET_INVALID'
        );
        await expect(
          runner.rollbackUserMessage(session, { ...target, itemId: selected.id })
        ).resolves.toEqual(expect.any(Number));
        const history = await runner.readOfficialConversation(session, {});
        if (history === undefined) throw new Error('Native history was not returned.');
        const retained = history.turns.find((turn) => turn.id === 'turn-2');
        expect(retained?.items.filter((item) => item.kind === 'user_message')).toHaveLength(1);
        expect(JSON.stringify(retained?.items)).toContain('keep first input');
        expect(JSON.stringify(history.turns)).not.toContain('remove selected steer');
        expect(JSON.stringify(history.turns)).not.toContain('remove later input');
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    }
  );

  it('enters Goal without changing the fixed MAR Agent access configuration', async () => {
    const database = new NodeDatabase(':memory:', 'node-mar-agent-goal');
    const workspace = database.saveWorkspace({
      path: '/workspace/mar-agent-goal',
      kind: 'DIRECTORY',
      gitSummary: null
    });
    const connector = new NodeConnector({
      reconnect: false,
      database,
      capabilities: {
        platform: 'linux',
        architecture: 'x64',
        nodeVersion: process.version,
        codex: { available: false },
        claudeCode: { available: false },
        marAgent: { available: true, version: '0.9.20' }
      }
    });
    try {
      const session = (
        connector as unknown as {
          runtime: {
            createAgentSession(input: Record<string, unknown>): { id: string };
          };
        }
      ).runtime.createAgentSession({
        workspaceId: workspace.id,
        runner: 'mar-agent',
        cwd: workspace.path,
        nativeControl: 'MAR_MANAGED',
        access: 'full-access'
      });

      const opened = (await operation(connector, 'session.command.execute', {
        sessionId: session.id,
        commandId: 'goal',
        input: '/goal'
      })) as {
        goalAccessChanged: boolean;
        session: {
          runner: string;
          access: string;
          commandStates: readonly { commandId: string; active: boolean; goal?: unknown }[];
        };
      };
      expect(opened).toMatchObject({
        goalAccessChanged: false,
        session: {
          runner: 'mar-agent',
          access: 'full-access',
          commandStates: [expect.objectContaining({ commandId: 'goal', active: true })]
        }
      });
      expect(
        opened.session.commandStates.find((state) => state.commandId === 'goal')?.goal
      ).toBeUndefined();
    } finally {
      connector.stop();
    }
  });

  it('closes unfinished tool rows when a partial branch ends during tool execution', () => {
    const [start] = codeModeEvents('run_code', 'pending', 'completed', []);
    const cancelled: AgentEvent = {
      type: 'execution.cancelled',
      sessionId: start.sessionId,
      executionId: start.executionId,
      turnId: start.turnId!,
      timestamp: '2026-10-02T00:00:01.000Z',
      sequence: 2,
      eventId: 'branch-end'
    };
    const project = (events: AgentEvent[]) =>
      projectMarAgentHistory(
        { id: 'branch' } as NodeAgentSession,
        events.map((event) => ({ kind: 'event', sequence: event.sequence, event }))
      )[0]?.items[0];
    expect(project([start])).toMatchObject({ status: 'IN_PROGRESS', completedAt: null });
    expect(project([start, cancelled])).toMatchObject({
      status: 'INTERRUPTED',
      completedAt: Date.parse(cancelled.timestamp)
    });
  });

  it('anchors completed live replies and received inputs to distinct native identities', () => {
    const normalizer = new MarAgentConversationNormalizer();
    const entry = {
      sequence: 1,
      sessionId: 'session',
      executionId: 'execution',
      turnId: 'turn',
      timestamp: new Date().toISOString(),
      text: 'Earlier'
    };
    const event = {
      ...entry,
      type: 'message.completed',
      itemId: 'item',
      eventId: 'event',
      phase: 'commentary',
      modelId: 'model',
      modelName: 'Model'
    } as const;
    expect(normalizer.normalize(event, { nodeExecutionId: 'run' })[0]?.payload).toMatchObject({
      rewindAfter: 'reply:turn:event'
    });
    expect(normalizer.normalize(event)[0]?.payload).not.toHaveProperty('rewindAfter');
    expect(normalizer.input({ ...entry, kind: 'user', recordId: 'record' }).payload).toMatchObject({
      rewindBefore: 'input:turn:record'
    });
  });

  it('discovers persisted native sessions after restart', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-agent-runner-home-'));
    try {
      const store = await JsonlSessionStore.open(home);
      const native = await store.createSession({ title: 'Persisted', workspace: '/workspace' });
      await store.append(native.id, {
        type: 'execution.header',
        payload: {
          modelId: 'shared-model',
          modelName: 'Shared Model',
          reasoningEffort: 'high'
        },
        executionId: 'execution',
        turnId: 'turn'
      });
      await store.append(native.id, {
        type: 'turn.user',
        payload: { prompt: 'hello', clientMessageId: 'client-message' },
        executionId: 'execution',
        turnId: 'turn'
      });
      await store.append(native.id, {
        type: 'message.completed',
        payload: {
          type: 'message.completed',
          eventId: 'message',
          sequence: 1,
          timestamp: '2026-01-01T00:00:00.000Z',
          sessionId: native.id,
          executionId: 'execution',
          turnId: 'turn',
          phase: 'final_answer',
          text: 'world'
        },
        executionId: 'execution',
        turnId: 'turn'
      });
      await store.close();
      const workspace = {
        id: 'workspace',
        path: '/workspace',
        kind: 'DIRECTORY' as const,
        gitSummary: null
      };
      const runner = new MarAgentRunner(home);
      const releaseSessionResources = vi.fn(async () => undefined);
      runner.setSessionResourceReleaser(releaseSessionResources);
      const sessions = await runner.discoverSessions(
        {
          workspaces: [workspace],
          createProjection: (input) => ({
            id: input.externalSessionId,
            nodeId: 'node',
            workspaceId: input.workspace.id,
            runner: input.runner,
            externalSessionId: input.externalSessionId,
            nativeControl: 'EXTERNAL',
            cwd: input.cwd,
            modelId: null,
            effort: null,
            access: null,
            customTitle: null,
            runnerTitle: input.title ?? null,
            pinnedAt: null,
            titleSource: 'RUNNER',
            lastActivityAt: input.lastActivityAt ?? 0,
            createdAt: 0
          })
        },
        workspace
      );
      expect(sessions).toEqual([
        expect.objectContaining({
          externalSessionId: native.id,
          runnerTitle: 'Persisted',
          modelId: 'shared-model',
          effort: 'high'
        })
      ]);
      await expect(runner.readOfficialConversation(sessions[0]!, {})).resolves.toMatchObject({
        turns: [
          {
            id: 'turn',
            rewind: { before: null, after: 'turn' },
            items: [
              {
                kind: 'user_message',
                payload: { text: 'hello', clientMessageId: 'client-message' }
              },
              { kind: 'assistant_message', payload: { text: 'world' } }
            ]
          }
        ]
      });
      // Use the Runner's installed SDK instance so the in-process lease is visible to its catalog.
      const writer = await RuntimeJsonlSessionStore.open(home);
      const release = await writer.acquireSessionLease(native.id);
      try {
        await expect(
          runner.forkNative(sessions[0]!, 'turn', 'Persisted (Busy Copy)')
        ).rejects.toMatchObject({ message: 'MAR_AGENT_SESSION_LOCKED' });
      } finally {
        await release();
        await writer.close();
      }
      const active = await RuntimeJsonlSessionStore.open(home);
      const finish = await active.acquireSessionLease(native.id, {});
      try {
        const empty = await runner.forkNative(sessions[0]!, 'before:turn', 'Live branch');
        expect(await active.read(empty)).toMatchObject([
          { type: 'session.created' },
          {
            type: 'model.context',
            payload: {
              role: 'user',
              content:
                '<mar_fork>\nThis conversation was forked from another conversation.\nThe preceding messages are inherited history.\n</mar_fork>'
            }
          }
        ]);
        await expect(
          runner.readOfficialConversation({ ...sessions[0]!, externalSessionId: empty }, {})
        ).resolves.toMatchObject({ turns: [{ items: [{ kind: 'fork_boundary' }] }] });
        await active.delete(empty);
        await expect(
          runner.forkNative(sessions[0]!, 'reply:turn:unknown', 'Missing')
        ).rejects.toThrow('MAR_AGENT_REWIND_TARGET_INVALID');
        const reply = await runner.forkNative(sessions[0]!, 'reply:turn:message', 'At message');
        expect((await active.read(reply)).slice(-3).map((r) => r.type)).toEqual([
          'message.completed',
          'execution.cancelled',
          'model.context'
        ]);
        await active.delete(reply);
      } finally {
        await finish();
        await active.close();
      }
      const forkedId = await runner.forkNative(sessions[0]!, 'turn', 'Persisted (Copy 1)');
      const forkedSession = {
        ...sessions[0]!,
        id: forkedId,
        externalSessionId: forkedId,
        runnerTitle: 'Persisted (Copy 1)'
      };
      await expect(runner.readOfficialConversation(forkedSession, {})).resolves.toMatchObject({
        turns: [
          {
            id: 'turn',
            rewind: { before: null, after: 'turn' },
            items: [
              { kind: 'user_message' },
              { kind: 'assistant_message' },
              { kind: 'fork_boundary' }
            ]
          }
        ]
      });
      expect(await runner.removeNative(sessions[0]!, native.id)).toBe(true);
      expect(await runner.removeNative(forkedSession, forkedId)).toBe(true);
      expect(releaseSessionResources).toHaveBeenCalledWith(native.id);
      await expect(
        runner.discoverSessions(
          {
            workspaces: [workspace],
            createProjection: (input) => ({
              ...sessions[0]!,
              id: input.externalSessionId,
              externalSessionId: input.externalSessionId
            })
          },
          workspace
        )
      ).resolves.toEqual([]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it('cleans a stale MAR Agent catalog entry without reporting a native deletion', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-agent-runner-stale-session-home-'));
    try {
      const store = await JsonlSessionStore.open(home);
      const native = await store.createSession({ title: 'Stale', workspace: '/workspace' });
      await store.close();
      await rm(join(home, '.mar', 'agent', 'sessions', native.id), {
        recursive: true,
        force: true
      });
      const runner = new MarAgentRunner(home);
      const session = {
        id: native.id,
        runner: 'mar-agent',
        externalSessionId: native.id
      } as NodeAgentSession;

      await expect(runner.removeNative(session, native.id)).resolves.toBe('MISSING');
      await expect(
        runner.discoverSessions(
          {
            workspaces: [
              { id: 'workspace', path: '/workspace', kind: 'DIRECTORY', gitSummary: null }
            ],
            createProjection: (input) =>
              ({
                id: input.externalSessionId,
                externalSessionId: input.externalSessionId
              }) as NodeAgentSession
          },
          { id: 'workspace', path: '/workspace', kind: 'DIRECTORY', gitSummary: null }
        )
      ).resolves.toEqual([]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it('pages native history without skipping turns trimmed from the latest page', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-agent-runner-history-home-'));
    try {
      const store = await JsonlSessionStore.open(home);
      const native = await store.createSession({ title: 'History', workspace: '/workspace' });
      for (let index = 1; index <= 12; index++) {
        const executionId = `execution-${index}`;
        const turnId = `turn-${index}`;
        await store.append(native.id, {
          type: 'turn.user',
          payload: { prompt: `question-${index}` },
          executionId,
          turnId
        });
        await store.append(native.id, {
          type: 'message.completed',
          payload: {
            type: 'message.completed',
            eventId: `message-${index}`,
            sequence: index,
            timestamp: `2026-01-01T00:00:${String(index).padStart(2, '0')}.000Z`,
            sessionId: native.id,
            executionId,
            turnId,
            phase: 'final_answer',
            text: `answer-${index}`
          },
          executionId,
          turnId
        });
      }
      await store.close();
      const session = {
        id: native.id,
        nodeId: 'node',
        workspaceId: 'workspace',
        runner: 'mar-agent' as const,
        externalSessionId: native.id,
        nativeControl: 'EXTERNAL' as const,
        cwd: '/workspace',
        modelId: null,
        effort: null,
        access: null,
        customTitle: null,
        runnerTitle: 'History',
        pinnedAt: null,
        titleSource: 'RUNNER' as const,
        lastActivityAt: 0,
        createdAt: 0
      };
      const runner = new MarAgentRunner(home);
      const latest = await runner.readOfficialConversation(session, { limit: 10 });
      expect(latest?.turns.map((turn) => turn.id)).toEqual(
        Array.from({ length: 10 }, (_, index) => `turn-${index + 3}`)
      );
      expect(latest?.turns[0]?.rewind).toEqual({ before: 'turn-2', after: 'turn-3' });
      const nextCursor = latest?.nextCursor;
      expect(nextCursor).toEqual(expect.any(String));
      if (nextCursor === null || nextCursor === undefined)
        throw new Error('Expected history cursor.');
      const older = await runner.readOfficialConversation(session, {
        cursor: nextCursor,
        limit: 10
      });
      expect(older?.turns.map((turn) => turn.id)).toEqual(['turn-1', 'turn-2']);
      expect(older?.turns.map((turn) => turn.rewind)).toEqual([
        { before: null, after: 'turn-1' },
        { before: 'turn-1', after: 'turn-2' }
      ]);
      expect(older?.nextCursor).toBeNull();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it('projects the pruned marker only on the final page at the history top', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-agent-runner-pruned-history-home-'));
    try {
      const store = await JsonlSessionStore.open(home);
      const native = await store.createSession({
        title: 'Pruned history',
        workspace: '/workspace'
      });
      await store.append(native.id, {
        type: 'turn.user',
        turnId: 'old',
        executionId: 'old',
        payload: { prompt: 'old'.repeat(5_000) }
      });
      await store.append(native.id, {
        type: 'turn.user',
        turnId: 'middle',
        executionId: 'middle',
        payload: { prompt: 'middle'.repeat(600) }
      });
      await store.compact(native.id, { summary: 'checkpoint one' });
      await store.append(native.id, {
        type: 'turn.user',
        turnId: 'new',
        executionId: 'new',
        payload: { prompt: 'new'.repeat(1_000) }
      });
      await store.compact(native.id, { summary: 'checkpoint two' });
      await store.append(native.id, {
        type: 'turn.user',
        turnId: 'newest',
        executionId: 'newest',
        payload: { prompt: 'newest'.repeat(600) }
      });
      const catalog = await openAgentSessionCatalog({ sessionStore: store });
      try {
        expect(
          await catalog.pruneSessionHistory(native.id, { maxBytes: 12_000, retainBytes: 5_000 })
        ).toMatchObject({ pruned: true });
        await store.append(native.id, {
          type: 'turn.user',
          turnId: 'later-one',
          executionId: 'later-one',
          payload: { prompt: 'later'.repeat(300) }
        });
        await store.append(native.id, {
          type: 'turn.user',
          turnId: 'later-two',
          executionId: 'later-two',
          payload: { prompt: 'latest'.repeat(300) }
        });
      } finally {
        await catalog.close();
      }
      await store.close();
      const session = {
        id: native.id,
        nodeId: 'node',
        workspaceId: 'workspace',
        runner: 'mar-agent' as const,
        externalSessionId: native.id,
        nativeControl: 'EXTERNAL' as const,
        cwd: '/workspace',
        modelId: null,
        effort: null,
        access: null,
        customTitle: null,
        runnerTitle: 'Pruned history',
        pinnedAt: null,
        titleSource: 'RUNNER' as const,
        lastActivityAt: 0,
        createdAt: 0
      };
      const runner = new MarAgentRunner(home);
      await expect(runner.readOfficialConversation(session, { limit: 10 })).resolves.toMatchObject({
        nextCursor: null,
        pruned: true
      });
      const page = await runner.readOfficialConversation(session, { limit: 1 });
      expect(page?.nextCursor).not.toBeNull();
      expect(page).not.toHaveProperty('pruned');
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

function operation(
  connector: NodeConnector,
  operationName: string,
  data: unknown
): Promise<unknown> {
  return (
    connector as unknown as {
      executeNodeOperation(operation: string, data: unknown): Promise<unknown>;
    }
  ).executeNodeOperation(operationName, data);
}
