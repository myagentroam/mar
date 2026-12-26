import { codeModeEvents } from './support/mar-agent-runner-fixture.js';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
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
import { describe, expect, it } from 'vitest';
import { MarAgentRunner } from '../../src/runner/mar-agent-runner.js';
import { type NodeAgentSession } from '../../src/database.js';
import { MarAgentConversationNormalizer } from '../../src/runner/mar-agent/conversation-normalizer.js';
import { projectMarAgentHistory } from '../../src/runner/mar-agent/history-projection.js';
import { projectConversationWorkProcesses } from '../../src/session/runtime/work-process.js';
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
    const items = codeModeEvents('run_code', 'outer-code-exec', 'completed', observations).flatMap(
      (event) => normalizer.normalize(event)
    );
    expect(items.find((item) => item.itemId === 'mar-agent-tool:source-patch')).toMatchObject({
      kind: 'file_change',
      status: 'COMPLETED',
      payload: { changes: [{ path: 'note.txt', change: 'ADDED', additions: 1, deletions: 0 }] }
    });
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
});
