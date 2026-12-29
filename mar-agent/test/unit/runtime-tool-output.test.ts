import {
  homes,
  model,
  HistoryAdapter,
  CalibratedNativeCompactAdapter,
  CompactOverflowFallbackAdapter,
  PersistedUsageAdapter
} from './support/runtime-fixture.js';
import { baseMessages, effectiveInstructions } from './support/model-context.js';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { waitForNewChild } from './support/subagent-wait.js';
import { LocalAgentHost } from '../../src/host.js';
import { type Agent, type AgentModelConfiguration } from '../../src/index.js';
import { RecoverableModelError } from '../../src/model/errors/common.js';
import { createAgentWithAdapter as createMarAgent } from '../../src/sdk/agent.js';
import { createSubagentExtension } from '../../extensions/subagent/src/index.js';
import {
  type ModelAdapter,
  type ModelEvent,
  type ModelRequest
} from '../../src/model/contracts.js';
import { openAgentSessionCatalog } from '../../src/sdk/session-catalog.js';
import { JsonlSessionStore } from '../../src/session/store/index.js';

class SkillSelectingAdapter implements ModelAdapter {
  readonly configuration = model;
  readonly requests: ModelRequest[] = [];
  async *start(request: ModelRequest): AsyncIterable<ModelEvent> {
    this.requests.push(request);
    if (this.requests.length === 1) {
      yield {
        type: 'client_tool.call',
        callId: 'skill-call',
        name: 'skill_load',
        arguments: { name: 'deploy' }
      };
      yield { type: 'completed', reason: 'tool_use' };
      return;
    }
    yield { type: 'text.completed', itemId: 'answer', text: 'deployed safely' };
    yield { type: 'completed', reason: 'completed' };
  }
}
class ResponsesHistoryAdapter implements ModelAdapter {
  readonly requests: ModelRequest[] = [];
  readonly configuration: AgentModelConfiguration = {
    ...model,
    protocol: 'OPENAI_RESPONSES',
    responsesPreviousResponseId: true
  };
  async *start(request: ModelRequest): AsyncIterable<ModelEvent> {
    this.requests.push(request);
    const sequence = this.requests.length;
    yield { type: 'response.started', responseId: `response-${sequence}` };
    yield {
      type: 'response.item',
      provider: 'OPENAI_RESPONSES',
      item: {
        type: 'reasoning',
        id: `reasoning-${sequence}`,
        encrypted_content: `opaque-${sequence}`,
        summary: []
      }
    };
    yield { type: 'text.completed', itemId: `answer-${sequence}`, text: `answer-${sequence}` };
    yield { type: 'completed', reason: 'completed' };
  }
}
class CompletedCommentaryEarlyEofAdapter implements ModelAdapter {
  readonly requests: ModelRequest[] = [];
  readonly configuration: AgentModelConfiguration = {
    ...model,
    protocol: 'OPENAI_RESPONSES',
    responsesPreviousResponseId: true
  };
  constructor(private readonly earlyEofFailures = 1) {}
  async *start(request: ModelRequest): AsyncIterable<ModelEvent> {
    this.requests.push(request);
    if (this.requests.length <= this.earlyEofFailures) {
      yield { type: 'response.started', responseId: 'response-interrupted' };
      yield {
        type: 'text.delta',
        itemId: 'commentary',
        phase: 'commentary',
        delta: 'Preparing the document structure.'
      };
      yield {
        type: 'response.item',
        provider: 'OPENAI_RESPONSES',
        item: {
          type: 'message',
          id: 'commentary',
          phase: 'commentary',
          status: 'completed',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Preparing the document structure.' }]
        }
      };
      yield {
        type: 'text.completed',
        itemId: 'commentary',
        phase: 'commentary',
        text: 'Preparing the document structure.'
      };
      throw new RecoverableModelError(
        'MAR_AGENT_MODEL_PROTOCOL_ERROR',
        'OpenAI Responses stream ended without a terminal event.',
        {
          details: { reason: 'OPENAI_RESPONSES_EARLY_EOF', retryAfter: '0' }
        }
      );
    }
    yield { type: 'response.started', responseId: 'response-recovered' };
    yield {
      type: 'text.completed',
      itemId: 'answer',
      phase: 'final_answer',
      text: 'Document completed in bounded sections.'
    };
    yield { type: 'completed', reason: 'completed' };
  }
}
class ToolCallEarlyEofAdapter implements ModelAdapter {
  readonly requests: ModelRequest[] = [];
  readonly configuration: AgentModelConfiguration = {
    ...model,
    protocol: 'OPENAI_RESPONSES',
    responsesPreviousResponseId: true
  };
  async *start(request: ModelRequest): AsyncIterable<ModelEvent> {
    this.requests.push(request);
    if (this.requests.length > 1) {
      yield { type: 'response.started', responseId: 'response-tool-recovered' };
      yield {
        type: 'text.completed',
        itemId: 'answer',
        phase: 'final_answer',
        text: 'Recovered after the interrupted tool round.'
      };
      yield { type: 'completed', reason: 'completed' };
      return;
    }
    yield { type: 'response.started', responseId: 'response-tool-interrupted' };
    yield {
      type: 'client_tool.call',
      callId: 'patch-interrupted',
      name: 'apply_patch',
      arguments: [
        '*** Begin Patch',
        '*** Add File: should-not-exist.txt',
        '+unexpected',
        '*** End Patch'
      ].join('\n')
    };
    throw new RecoverableModelError(
      'MAR_AGENT_MODEL_PROTOCOL_ERROR',
      'OpenAI Responses stream ended without a terminal event.',
      {
        details: { reason: 'OPENAI_RESPONSES_EARLY_EOF' }
      }
    );
  }
}
class ExecPersistenceAdapter implements ModelAdapter {
  readonly configuration = model;
  readonly requests: ModelRequest[] = [];
  async *start(request: ModelRequest): AsyncIterable<ModelEvent> {
    this.requests.push(request);
    if (this.requests.length === 1) {
      yield {
        type: 'client_tool.call',
        callId: 'exec-1',
        name: 'run_command',
        arguments: {
          command: `${JSON.stringify(process.execPath)} -e "process.stdout.write('persisted-output')"`
        }
      };
      yield { type: 'completed', reason: 'tool_use' };
      return;
    }
    yield { type: 'text.completed', itemId: 'answer', text: 'done' };
    yield { type: 'completed', reason: 'completed' };
  }
}
class LargeExecPreviewAdapter implements ModelAdapter {
  readonly configuration = model;
  readonly requests: ModelRequest[] = [];
  async *start(request: ModelRequest): AsyncIterable<ModelEvent> {
    this.requests.push(request);
    if (this.requests.length === 1) {
      yield {
        type: 'client_tool.call',
        callId: 'large-exec-preview',
        name: 'run_command',
        arguments: {
          command: `${JSON.stringify(process.execPath)} -e "process.stdout.write('out\\\\n'.repeat(7000)); process.stderr.write('err\\\\n'.repeat(7000))"`
        }
      };
      yield { type: 'completed', reason: 'tool_use' };
      return;
    }
    yield { type: 'text.completed', itemId: 'answer', text: 'done' };
    yield { type: 'completed', reason: 'completed' };
  }
}
class HostedExecResourceAdapter implements ModelAdapter {
  readonly configuration = model;
  readonly requests: ModelRequest[] = [];
  async *start(request: ModelRequest): AsyncIterable<ModelEvent> {
    this.requests.push(request);
    if (this.requests.length === 1) {
      yield {
        type: 'client_tool.call',
        callId: 'hosted-exec',
        name: 'run_command',
        arguments: {
          command: `${JSON.stringify(process.execPath)} -e "setInterval(() => {}, 1000)"`,
          cwd: 'output',
          yieldMs: 0,
          timeoutMs: 30_000
        }
      };
      yield { type: 'completed', reason: 'tool_use' };
      return;
    }
    yield { type: 'text.completed', itemId: 'answer', text: 'done' };
    yield { type: 'completed', reason: 'completed' };
  }
}
class SubagentAdapter implements ModelAdapter {
  readonly configuration = model;
  constructor(readonly requests: ModelRequest[] = []) {}
  async *start(request: ModelRequest): AsyncIterable<ModelEvent> {
    this.requests.push(request);
    const child = effectiveInstructions(request).includes('delegated subagent');
    const wait = !child && waitForNewChild(request);
    if (wait) {
      yield wait;
      yield { type: 'completed', reason: 'tool_use' };
      return;
    }
    const hasToolResult = request.messages.some((message) => message.role === 'tool');
    if (!hasToolResult) {
      if (child) {
        yield {
          type: 'client_tool.call',
          callId: 'child-read',
          name: 'read',
          arguments: { reads: [{ path: 'input.txt' }] }
        };
        yield {
          type: 'client_tool.call',
          callId: 'child-read-second',
          name: 'read',
          arguments: { reads: [{ path: 'input-second.txt' }] }
        };
        yield {
          type: 'client_tool.call',
          callId: 'child-move',
          name: 'apply_patch',
          arguments: {
            input:
              '*** Begin Patch\n*** Update File: move.txt\n*** Move to: moved.txt\n*** End Patch'
          }
        };
      } else
        yield {
          type: 'client_tool.call',
          callId: 'parent-task',
          name: 'agent_start',
          arguments: {
            title: 'Inspect input',
            description: 'Inspect input',
            content: 'Read input.txt',
            role: 'explore'
          }
        };
      yield { type: 'completed', reason: 'tool_use' };
      return;
    }
    if (child && !hasToolResult) {
      yield {
        type: 'client_tool.call',
        callId: 'child-read',
        name: 'read',
        arguments: { reads: [{ path: 'input.txt' }] }
      };
      yield { type: 'completed', reason: 'tool_use' };
      return;
    }
    yield {
      type: 'text.completed',
      itemId: child ? 'child-final' : 'parent-final',
      text: child ? 'x'.repeat(16_384 + 100) : 'parent done'
    };
    yield { type: 'completed', reason: 'completed' };
  }
}
class EmptyFinalSubagentAdapter implements ModelAdapter {
  readonly configuration = model;
  readonly requests: ModelRequest[] = [];
  async *start(request: ModelRequest): AsyncIterable<ModelEvent> {
    this.requests.push(request);
    const child = effectiveInstructions(request).includes('delegated subagent');
    const wait = !child && waitForNewChild(request);
    if (wait) {
      yield wait;
      yield { type: 'completed', reason: 'tool_use' };
      return;
    }
    const hasToolResult = request.messages.some((message) => message.role === 'tool');
    if (!child && !hasToolResult) {
      yield {
        type: 'client_tool.call',
        callId: 'parent-task',
        name: 'agent_start',
        arguments: {
          title: 'Inspect input',
          description: 'Inspect input',
          content: 'Read input.txt',
          role: 'explore'
        }
      };
      yield { type: 'completed', reason: 'tool_use' };
      return;
    }
    if (child && !hasToolResult) {
      yield {
        type: 'text.completed',
        itemId: 'preliminary',
        text: 'Preliminary text before reading evidence.'
      };
      yield {
        type: 'client_tool.call',
        callId: 'child-read',
        name: 'read',
        arguments: { reads: [{ path: 'input.txt' }] }
      };
      yield { type: 'completed', reason: 'tool_use' };
      return;
    }
    if (child) {
      yield { type: 'completed', reason: 'completed' };
      return;
    }
    yield { type: 'text.completed', itemId: 'parent-final', text: 'parent done' };
    yield { type: 'completed', reason: 'completed' };
  }
}
class NoProgressAdapter implements ModelAdapter {
  readonly configuration = model;
  calls = 0;
  async *start(): AsyncIterable<ModelEvent> {
    this.calls++;
    if (this.calls > 3) {
      yield { type: 'text.completed', itemId: 'final', text: 'repeated checks complete' };
      yield { type: 'completed', reason: 'completed' };
      return;
    }
    yield {
      type: 'client_tool.call',
      callId: `repeat-${this.calls}`,
      name: 'read',
      arguments: { reads: [{ path: 'input.txt' }] }
    };
    yield { type: 'completed', reason: 'tool_use' };
  }
}
class BatchedNoProgressAdapter implements ModelAdapter {
  readonly configuration = model;
  calls = 0;
  async *start(): AsyncIterable<ModelEvent> {
    this.calls++;
    if (this.calls > 3) {
      yield { type: 'text.completed', itemId: 'final', text: 'batched checks complete' };
      yield { type: 'completed', reason: 'completed' };
      return;
    }
    for (const suffix of ['first', 'second'])
      yield {
        type: 'client_tool.call',
        callId: `${suffix}-${this.calls}`,
        name: 'read',
        arguments: { reads: [{ path: `${suffix}.txt` }] }
      };
    yield { type: 'completed', reason: 'tool_use' };
  }
}
class ToolRecoveryAdapter implements ModelAdapter {
  readonly configuration = model;
  calls = 0;
  readonly requests: ModelRequest[] = [];
  async *start(request: ModelRequest): AsyncIterable<ModelEvent> {
    this.calls++;
    this.requests.push(request);
    if (this.calls <= 2) {
      yield {
        type: 'client_tool.call',
        callId: `patch-${this.calls}`,
        name: 'apply_patch',
        arguments:
          this.calls === 1
            ? { input: 'invalid patch' }
            : {
                input:
                  '*** Begin Patch\n*** Update File: input.txt\n@@\n-before\n+after\n*** End Patch'
              }
      };
      yield { type: 'completed', reason: 'tool_use' };
      return;
    }
    yield { type: 'text.completed', itemId: 'recovered', text: 'recovered' };
    yield { type: 'completed', reason: 'completed' };
  }
}
class MalformedToolRecoveryAdapter implements ModelAdapter {
  readonly configuration = model;
  calls = 0;
  readonly requests: ModelRequest[] = [];
  async *start(request: ModelRequest): AsyncIterable<ModelEvent> {
    this.calls++;
    this.requests.push(request);
    if (this.calls === 1) {
      yield {
        type: 'client_tool.call',
        callId: 'malformed-1',
        name: 'read',
        arguments: {},
        argumentError: 'Tool arguments are invalid JSON.'
      };
      yield { type: 'completed', reason: 'tool_use' };
      return;
    }
    yield { type: 'text.completed', itemId: 'corrected', text: 'corrected' };
    yield { type: 'completed', reason: 'completed' };
  }
}
class AppendOnlyToolCompactAdapter implements ModelAdapter {
  readonly requests: ModelRequest[] = [];
  private normalCalls = 0;
  constructor(readonly configuration: AgentModelConfiguration) {}
  async *start(request: ModelRequest): AsyncIterable<ModelEvent> {
    this.requests.push(request);
    if (request.toolChoice === 'none') {
      yield { type: 'text.completed', itemId: 'summary', text: 'append-only tool summary' };
      yield { type: 'completed', reason: 'completed' };
      return;
    }
    this.normalCalls++;
    if (this.normalCalls === 1) {
      yield {
        type: 'response.item',
        provider: 'OPENAI_RESPONSES',
        item: {
          type: 'reasoning',
          id: 'large-reasoning',
          encrypted_content: 'opaque-tool-evidence'.repeat(4_000),
          summary: []
        }
      };
      yield {
        type: 'client_tool.call',
        callId: 'small-read',
        name: 'read',
        arguments: { reads: [{ path: 'small.txt' }] }
      };
      yield {
        type: 'usage',
        usage: {
          inputTokens: 18_000,
          contextInputTokens: 18_000,
          outputTokens: 100,
          rolloutBudgetUnits: 60
        }
      };
      yield { type: 'completed', reason: 'tool_use' };
      return;
    }
    yield {
      type: 'text.completed',
      itemId: 'answer',
      text: 'continued after append-only tool compact'
    };
    yield { type: 'completed', reason: 'completed' };
  }
}

describe('agent runtime', () => {
  it.each([undefined, '', '   '])(
    'ignores malformed Compact records and falls back from an empty replacement summary (%j)',
    async (replacementSummary) => {
      const home = await mkdtemp(join(tmpdir(), 'mar-runtime-invalid-compact-'));
      homes.push(home);
      const workspace = join(home, 'workspace');
      await import('node:fs/promises').then(({ mkdir }) => mkdir(workspace));
      const store = await JsonlSessionStore.open(home);
      const session = await store.createSession({ title: 'Compact validation', workspace });
      await store.compact(session.id, {
        summary: 'valid handoff',
        ...(replacementSummary === undefined
          ? {}
          : {
              replacementHistory: [
                { role: 'user' as const, content: replacementSummary, kind: 'summary' as const }
              ]
            })
      });
      await store.append(session.id, {
        type: 'compact.completed',
        payload: { summary: '   ' }
      });
      await store.close();

      const adapter = new HistoryAdapter();
      const agent = await createMarAgent(
        {
          mode: 'normal',
          host: new LocalAgentHost({ homeDirectory: home, workspace }),
          models: [model]
        },
        () => adapter
      );
      await (await agent.openSession(session.id)).run({ prompt: 'continue' }).result();

      expect(baseMessages(adapter.requests[0]!)).toEqual([
        expect.objectContaining({
          role: 'user',
          content: expect.stringContaining(
            'The previously provided AGENTS.md instructions no longer apply.'
          )
        }),
        expect.objectContaining({
          role: 'user',
          content: expect.stringContaining('valid handoff')
        }),
        {
          role: 'user',
          contextKind: 'environment',
          content: expect.stringContaining(`<cwd>${workspace}</cwd>`)
        },
        {
          role: 'user',
          content: 'continue',
          metadata: { source: 'user', receivedAt: expect.any(String), recordId: expect.any(String) }
        }
      ]);
      await agent.dispose();
    }
  );
  it('persists provider context as local authority across Agent recreation', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-provider-context-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await import('node:fs/promises').then(({ mkdir }) => mkdir(workspace));
    const adapter = new ResponsesHistoryAdapter();
    const create = () =>
      createMarAgent(
        {
          mode: 'normal',
          host: new LocalAgentHost({ homeDirectory: home, workspace }),
          models: [adapter.configuration]
        },
        () => adapter
      );
    let agent = await create();
    const session = await agent.createSession({ workspace, title: 'Subagent' });
    await session.run({ prompt: 'first' }).result();
    await session.run({ prompt: 'second' }).result();
    const sessionId = session.id;
    await agent.dispose();
    agent = await create();
    await (await agent.openSession(sessionId)).run({ prompt: 'third' }).result();
    expect(adapter.requests[2]?.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: 'provider',
          provider: 'OPENAI_RESPONSES',
          providerModelId: 'coding',
          item: expect.objectContaining({ encrypted_content: 'opaque-1' })
        }),
        expect.objectContaining({
          role: 'provider',
          provider: 'OPENAI_RESPONSES',
          item: expect.objectContaining({ encrypted_content: 'opaque-2' })
        })
      ])
    );
    await agent.dispose();
  });
  it('continues from completed commentary after an early Responses EOF without duplicating it', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-commentary-eof-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await import('node:fs/promises').then(({ mkdir }) => mkdir(workspace));
    const adapter = new CompletedCommentaryEarlyEofAdapter();
    const agent = await createMarAgent(
      {
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: home, workspace }),
        models: [adapter.configuration]
      },
      () => adapter
    );
    const session = await agent.createSession({ workspace, title: 'Commentary recovery' });
    const handle = session.run({ prompt: 'write the document' });
    const events = [];
    for await (const event of handle) events.push(event);

    await expect(handle.result()).resolves.toMatchObject({
      status: 'completed',
      finalAnswer: 'Document completed in bounded sections.'
    });
    expect(adapter.requests).toHaveLength(2);
    expect(adapter.requests[1]?.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: 'provider',
          provider: 'OPENAI_RESPONSES',
          item: expect.objectContaining({
            type: 'message',
            id: 'commentary',
            status: 'completed'
          })
        }),
        { role: 'assistant', content: 'Preparing the document structure.', commentary: true }
      ])
    );
    expect(adapter.requests[1]?.messages.some((message) => message.role === 'tool_call')).toBe(
      false
    );
    expect(
      events.filter(
        (event) =>
          event.type === 'message.completed' &&
          event.phase === 'commentary' &&
          event.text === 'Preparing the document structure.'
      )
    ).toHaveLength(1);
    expect(events.some((event) => event.type === 'execution.failed')).toBe(false);
    await agent.dispose();
  });
  it('limits completed-output early EOF recovery to five total attempts', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-commentary-eof-limit-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await import('node:fs/promises').then(({ mkdir }) => mkdir(workspace));
    const adapter = new CompletedCommentaryEarlyEofAdapter(5);
    const agent = await createMarAgent(
      {
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: home, workspace }),
        models: [adapter.configuration]
      },
      () => adapter
    );
    const session = await agent.createSession({ workspace, title: 'Commentary recovery limit' });

    await expect(session.run({ prompt: 'write the document' }).result()).resolves.toMatchObject({
      status: 'failed',
      errorCode: 'MAR_AGENT_MODEL_PROTOCOL_ERROR'
    });
    expect(adapter.requests).toHaveLength(5);
    await agent.dispose();
  });
  it('executes a complete tool call and automatically recovers when a Responses stream ends early', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-tool-eof-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await import('node:fs/promises').then(({ mkdir }) => mkdir(workspace));
    const adapter = new ToolCallEarlyEofAdapter();
    const agent = await createMarAgent(
      {
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: home, workspace }),
        models: [adapter.configuration]
      },
      () => adapter
    );
    const session = await agent.createSession({ workspace, title: 'Tool EOF boundary' });
    const handle = session.run({ prompt: 'apply the patch' });
    const events = [];
    for await (const event of handle) events.push(event);

    await expect(handle.result()).resolves.toMatchObject({
      status: 'completed',
      finalAnswer: 'Recovered after the interrupted tool round.'
    });
    expect(adapter.requests).toHaveLength(2);
    expect(adapter.requests[1]?.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ role: 'tool_call', callId: 'patch-interrupted' }),
        expect.objectContaining({ role: 'tool', callId: 'patch-interrupted' })
      ])
    );
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'tool.started', callId: 'patch-interrupted' }),
        expect.objectContaining({ type: 'tool.completed', callId: 'patch-interrupted' })
      ])
    );
    await expect(readFile(join(workspace, 'should-not-exist.txt'), 'utf8')).resolves.toBe(
      'unexpected\n'
    );
    await agent.dispose();
  });
  it('discovers skills by description and loads the selected body only through the skill tool', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-instructions-'));
    homes.push(home);
    const project = join(home, 'project');
    const workspace = join(project, 'packages', 'app');
    const nestedWorkspace = join(workspace, 'src');
    const userAgents = join(home, '.agents');
    const skill = join(project, '.agents', 'skills', 'deploy');
    const { mkdir } = await import('node:fs/promises');
    await Promise.all([
      mkdir(userAgents, { recursive: true }),
      mkdir(join(project, '.git'), { recursive: true }),
      mkdir(join(project, '.agents'), { recursive: true }),
      mkdir(workspace, { recursive: true }),
      mkdir(nestedWorkspace, { recursive: true }),
      mkdir(skill, { recursive: true })
    ]);
    await Promise.all([
      writeFile(join(userAgents, 'AGENTS.md'), 'USER_RULE_SHOULD_NOT_LOAD'),
      writeFile(join(userAgents, 'AGENTS.override.md'), 'USER_RULE'),
      writeFile(join(project, '.agents', 'AGENTS.md'), 'DOT_RULE_SHOULD_NOT_LOAD'),
      writeFile(join(project, '.agents', 'AGENTS.override.md'), 'DOT_RULE'),
      writeFile(join(project, 'AGENTS.md'), 'ROOT_RULE'),
      writeFile(join(project, 'packages', 'AGENTS.md'), 'PACKAGE_RULE_SHOULD_NOT_LOAD'),
      writeFile(join(project, 'packages', 'AGENTS.override.md'), 'PACKAGE_OVERRIDE'),
      writeFile(join(workspace, 'AGENTS.md'), 'APP_RULE'),
      writeFile(join(nestedWorkspace, 'AGENTS.md'), 'NESTED_RULE_NOT_AUTOLOADED'),
      writeFile(
        join(skill, 'SKILL.md'),
        '---\ndescription: Deploy safely\n---\nSKILL_BODY\n[checklist](references/checklist.md)'
      ),
      mkdir(join(skill, 'references'), { recursive: true }).then(() =>
        writeFile(join(skill, 'references', 'checklist.md'), 'RESOURCE_BODY')
      )
    ]);
    await Promise.all(
      Array.from({ length: 11 }, (_, index) =>
        writeFile(join(skill, 'references', `resource-${String(index).padStart(2, '0')}.md`), 'x')
      )
    );
    const outsideResource = join(home, 'outside-resource.md');
    await writeFile(outsideResource, 'OUTSIDE_RESOURCE');
    await import('node:fs/promises').then(({ symlink }) =>
      symlink(outsideResource, join(skill, 'references', 'outside-link.md'))
    );
    const adapter = new SkillSelectingAdapter();
    const agent = await createMarAgent(
      {
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: home, workspace }),
        models: [model]
      },
      () => adapter
    );
    const session = await agent.createSession({ workspace, title: 'Instructions' });
    await session.run({ prompt: 'Release the application safely.' }).result();
    const system = effectiveInstructions(adapter.requests[0]!);
    const instructions = adapter.requests[0]!.messages[0]!.content;
    expect(instructions.indexOf('USER_RULE')).toBeLessThan(instructions.indexOf('ROOT_RULE'));
    expect(instructions.indexOf('ROOT_RULE')).toBeLessThan(
      instructions.indexOf('PACKAGE_OVERRIDE')
    );
    expect(instructions.indexOf('PACKAGE_OVERRIDE')).toBeLessThan(instructions.indexOf('APP_RULE'));
    expect(instructions).not.toContain('USER_RULE_SHOULD_NOT_LOAD');
    expect(instructions).not.toContain('DOT_RULE');
    expect(instructions).not.toContain('DOT_RULE_SHOULD_NOT_LOAD');
    expect(instructions).not.toContain('PACKAGE_RULE_SHOULD_NOT_LOAD');
    expect(instructions).not.toContain('NESTED_RULE_NOT_AUTOLOADED');
    expect(system).not.toContain('APP_RULE');
    expect(system).toContain('The Runtime supplies applicable AGENTS.md instructions');
    expect(system).not.toContain('Do not independently search for or reread AGENTS.md files');
    expect(system).toContain('a trusted instruction explicitly asks to load and follow it');
    expect(system).not.toContain('check for applicable AGENTS.md');
    const catalog = adapter.requests[0]!.messages.find(
      (message) => message.contextualBlock?.id === 'runtime:skills'
    )?.content;
    expect(catalog).toContain('deploy: Deploy safely');
    expect(catalog).toContain('source:');
    expect(catalog).not.toContain('SKILL_BODY');
    expect(system).not.toContain('SKILL_BODY');
    expect(adapter.requests[0]!.tools.map((tool) => tool.name)).toContain('skill_load');
    const selected = adapter.requests[1]!.messages.find(
      (message) => message.contextualBlock?.id === 'runtime:loaded-skill:deploy'
    )?.content;
    expect(selected).toContain('SKILL_BODY');
    expect(selected).not.toContain('RESOURCE_BODY');
    expect(selected).toContain('<mar_skill ');
    expect(selected).toContain(join(skill, 'references', 'checklist.md'));
    expect(selected?.match(/<file path=/gu)).toHaveLength(10);
    expect(selected).not.toContain('outside-link.md');
    expect(selected).not.toContain('resource-09.md');
    await agent.dispose();
  });
  it('loads hosted instructions from a physical mirror without exposing that path', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-hosted-instructions-'));
    homes.push(home);
    const physicalWorkspace = join(home, 'private-template-content');
    const skill = join(physicalWorkspace, '.agents', 'skills', 'deploy');
    const { mkdir } = await import('node:fs/promises');
    await mkdir(join(skill, 'references'), { recursive: true });
    await Promise.all([
      writeFile(join(physicalWorkspace, 'AGENTS.md'), 'HOSTED_WORKSPACE_RULE'),
      writeFile(
        join(skill, 'SKILL.md'),
        '---\ndescription: Deploy hosted output\n---\nHOSTED_SKILL_BODY'
      ),
      writeFile(join(skill, 'references', 'checklist.md'), 'HOSTED_RESOURCE')
    ]);
    const adapter = new SkillSelectingAdapter();
    const agent = await createMarAgent(
      {
        mode: 'node',
        host: new LocalAgentHost({
          homeDirectory: home,
          workspace: physicalWorkspace,
          mode: 'node',
          restrictPaths: true,
          workspaceWritable: false,
          pathMounts: [
            {
              logicalPath: '/workspace',
              physicalPath: physicalWorkspace,
              writable: false
            }
          ]
        }),
        models: [model],
        workspaceMapping: {
          physicalPath: physicalWorkspace,
          logicalPath: '/workspace'
        }
      },
      () => adapter
    );
    const session = await agent.createSession({
      workspace: '/workspace',
      title: 'Hosted instructions'
    });

    await session.run({ prompt: 'Deploy safely.' }).result();

    const system = effectiveInstructions(adapter.requests[0]!);
    const instructions = adapter.requests[0]!.messages[0]!.content;
    const environment = adapter.requests[0]!.messages.find(
      (message) => message.contextKind === 'environment'
    )?.content;
    expect(environment).toContain('<cwd>/workspace</cwd>');
    expect(environment).not.toContain(physicalWorkspace);
    expect(system).not.toContain('HOSTED_WORKSPACE_RULE');
    expect(instructions).toContain('HOSTED_WORKSPACE_RULE');
    const catalog = adapter.requests[0]!.messages.find(
      (message) => message.contextualBlock?.id === 'runtime:skills'
    )?.content;
    expect(catalog).toContain('source: /workspace/.agents/skills/deploy');
    expect(catalog).not.toContain(physicalWorkspace);
    expect(system).not.toContain(physicalWorkspace);
    expect(instructions).not.toContain(physicalWorkspace);
    const selected = adapter.requests[1]!.messages.find(
      (message) => message.contextualBlock?.id === 'runtime:loaded-skill:deploy'
    )?.content;
    expect(selected).toContain('baseDirectory="/workspace/.agents/skills/deploy"');
    expect(selected).toContain(
      '<file path="/workspace/.agents/skills/deploy/references/checklist.md" />'
    );
    expect(selected).not.toContain(physicalWorkspace);
    await agent.dispose();
  });
  it('projects hosted managed process cwd without exposing physical mount paths', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-hosted-resources-'));
    homes.push(home);
    const physicalWorkspace = join(home, 'private-template-content');
    const physicalOutput = join(home, 'private-conversation-output');
    const { mkdir } = await import('node:fs/promises');
    await Promise.all([mkdir(physicalWorkspace), mkdir(physicalOutput)]);
    const adapter = new HostedExecResourceAdapter();
    const agent = await createMarAgent(
      {
        mode: 'node',
        host: new LocalAgentHost({
          homeDirectory: home,
          workspace: physicalWorkspace,
          mode: 'node',
          restrictPaths: true,
          workspaceWritable: false,
          pathMounts: [
            {
              logicalPath: '/workspace',
              physicalPath: physicalWorkspace,
              writable: false
            },
            {
              logicalPath: '/workspace/output',
              physicalPath: physicalOutput,
              writable: true
            }
          ]
        }),
        models: [model],
        workspaceMapping: {
          physicalPath: physicalWorkspace,
          logicalPath: '/workspace'
        }
      },
      () => adapter
    );
    try {
      const session = await agent.createSession({
        workspace: '/workspace',
        title: 'Hosted resources'
      });
      expect((await session.run({ prompt: 'Start the process.' }).result()).status).toBe(
        'completed'
      );
      expect((await session.run({ prompt: 'Resume the process.' }).result()).status).toBe(
        'completed'
      );
      expect(JSON.stringify(adapter.requests[2]!.messages)).not.toContain(
        '# Earlier work (snapshot)'
      );
      expect((await session.compact().result()).status).toBe('completed');
      expect((await session.run({ prompt: 'Resume after Compact.' }).result()).status).toBe(
        'completed'
      );

      const resumedRequest = adapter.requests.at(-1)!;
      const resumedContext = resumedRequest.messages.map((message) => message.content).join('\n');
      expect(resumedRequest.system).not.toContain('# Earlier work (snapshot)');
      expect(resumedContext).toContain('# Earlier work (snapshot)');
      expect(resumedContext).toContain('; status: running; cwd: /workspace/output;');
      expect(resumedContext).not.toContain(physicalWorkspace);
      expect(resumedContext).not.toContain(physicalOutput);
    } finally {
      await agent.dispose();
    }
  });
  it('runs an explore subagent through the external extension', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-subagent-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await import('node:fs/promises').then(({ mkdir }) =>
      mkdir(join(workspace, 'src'), { recursive: true })
    );
    await writeFile(join(workspace, 'input.txt'), 'subagent content\n');
    await writeFile(join(workspace, 'input-second.txt'), 'more content\n');
    await writeFile(join(workspace, 'move.txt'), 'move content\n');
    await writeFile(join(workspace, 'AGENTS.md'), 'SUBAGENT_SCOPED_RULE\n');
    await writeFile(join(workspace, 'src', 'AGENTS.md'), 'SUBAGENT_NESTED_RULE_NOT_AUTOLOADED\n');
    const requests: ModelRequest[] = [];
    const agent: Agent = await createMarAgent(
      {
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: home, workspace }),
        models: [{ ...model, conversationModel: true, subagentModel: true }],
        extensions: [createSubagentExtension({ agent: () => agent })]
      },
      () => new SubagentAdapter(requests)
    );
    const session = await agent.createSession({ workspace, title: 'Subagent' });
    const handle = session.run({ prompt: 'delegate' });
    const events = [];
    for await (const event of handle) events.push(event);
    expect(await handle.result()).toMatchObject({
      status: 'completed',
      finalAnswer: 'parent done'
    });
    const startResult = events.find(
      (event) => event.type === 'tool.completed' && event.toolName === 'agent_start'
    );
    const waitResult = events.find(
      (event) => event.type === 'tool.completed' && event.toolName === 'agent_wait'
    );
    if (startResult?.type !== 'tool.completed' || waitResult?.type !== 'tool.completed')
      throw new Error('Missing external subagent start or wait result.');
    const startedChild = JSON.parse(startResult.summary);
    expect(startedChild).toMatchObject({ start: { status: 'accepted' } });
    expect((await agent.getSession(startedChild.agentId)).source).toMatchObject({
      type: 'subagent',
      description: 'Inspect input',
      role: 'explore'
    });
    expect(waitResult.summary).toContain('"status":"SUCCEEDED"');
    const childRequest = requests.find((request) =>
      effectiveInstructions(request).includes('delegated subagent')
    );
    const childInstructions = childRequest?.messages[0]?.content;
    const childEnvironment = childRequest?.messages[1];
    expect(childEnvironment).toMatchObject({
      role: 'user',
      content: expect.stringContaining(`<cwd>${workspace}</cwd>`)
    });
    expect(childEnvironment?.content).toContain('<shell>');
    expect(childEnvironment?.content).toContain('<architecture>');
    expect(childRequest?.system).not.toContain(workspace);
    expect(childRequest?.system).not.toContain('SUBAGENT_SCOPED_RULE');
    expect(childInstructions).toContain('SUBAGENT_SCOPED_RULE');
    expect(childInstructions).not.toContain('SUBAGENT_NESTED_RULE_NOT_AUTOLOADED');
    expect(childRequest?.system).toContain(
      'The Runtime supplies applicable AGENTS.md instructions'
    );
    expect(childRequest?.system).not.toContain(
      'Do not independently search for or reread AGENTS.md files'
    );
    expect(childRequest?.system).toContain(
      'a trusted instruction explicitly asks to load and follow it'
    );
    expect(childRequest?.system).not.toContain('check for applicable AGENTS.md');
    expect(childInstructions).toContain('Project instructions');
    expect(childRequest?.tools.map((tool) => tool.name)).not.toContain('skill_load');
    const childContinuation = requests.filter((request) =>
      effectiveInstructions(request).includes('delegated subagent')
    )[1];
    expect(childContinuation?.messages.slice(-6).map((message) => message.role)).toEqual([
      'tool_call',
      'tool_call',
      'tool_call',
      'tool',
      'tool',
      'tool'
    ]);
    const childReadResults = childContinuation?.messages
      .filter((message) => message.role === 'tool')
      .map((message) => message.content);
    expect(childReadResults).toEqual(
      expect.arrayContaining([
        expect.stringContaining('input.txt'),
        expect.stringContaining('subagent content'),
        expect.stringContaining('input-second.txt'),
        expect.stringContaining('more content')
      ])
    );
    const parentContinuation = requests.filter(
      (request) => !effectiveInstructions(request).includes('delegated subagent')
    )[2];
    const taskResult = JSON.parse(
      parentContinuation?.messages.findLast((message) => message.role === 'tool')?.content ?? '{}'
    );
    expect(taskResult).toMatchObject({
      waitOutcome: 'completion',
      agents: [{ agentId: startedChild.agentId, status: 'SUCCEEDED', summaryTruncated: true }]
    });
    const [childResult] = taskResult.agents;
    expect(Buffer.byteLength(childResult.summary)).toBeLessThanOrEqual(16_384);
    expect(childResult).not.toHaveProperty('evidence');
    expect(childResult.changedFiles).toEqual(['move.txt', 'moved.txt']);
    await agent.dispose();
    const catalog = await openAgentSessionCatalog({ homeDirectory: home });
    try {
      const history = await catalog.history(session.id);
      expect(history.entries).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'event',
            event: expect.objectContaining({
              type: 'tool.completed',
              toolName: 'agent_wait'
            })
          })
        ])
      );
    } finally {
      await catalog.close();
    }
  });
  it('fails a subagent that completes without a final-round summary', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-subagent-empty-final-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await import('node:fs/promises').then(({ mkdir }) => mkdir(workspace));
    await writeFile(join(workspace, 'input.txt'), 'subagent content\n');
    const adapter = new EmptyFinalSubagentAdapter();
    const agent: Agent = await createMarAgent(
      {
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: home, workspace }),
        models: [{ ...model, conversationModel: true, subagentModel: true }],
        extensions: [createSubagentExtension({ agent: () => agent })]
      },
      () => adapter
    );
    const session = await agent.createSession({ workspace, title: 'Subagent empty final' });
    const handle = session.run({ prompt: 'delegate' });
    const events = [];
    for await (const event of handle) events.push(event);

    await expect(handle.result()).resolves.toMatchObject({
      status: 'completed',
      finalAnswer: 'parent done'
    });
    const waitResult = events.find(
      (event) => event.type === 'tool.completed' && event.toolName === 'agent_wait'
    );
    if (waitResult?.type !== 'tool.completed')
      throw new Error('Missing external subagent wait result.');
    expect(JSON.parse(waitResult.summary)).toMatchObject({
      waitOutcome: 'completion',
      agents: [
        {
          status: 'FAILED',
          errorCode: 'MAR_AGENT_SUBAGENT_FAILED',
          errorMessage: 'Subagent completed without a final summary.'
        }
      ]
    });
    const parentContinuation = adapter.requests.filter(
      (request) => !effectiveInstructions(request).includes('delegated subagent')
    )[2];
    expect(
      JSON.parse(
        parentContinuation?.messages.findLast((message) => message.role === 'tool')?.content ?? '{}'
      )
    ).toMatchObject({
      waitOutcome: 'completion',
      agents: [
        {
          status: 'FAILED',
          errorCode: 'MAR_AGENT_SUBAGENT_FAILED',
          errorMessage: 'Subagent completed without a final summary.'
        }
      ]
    });
    await agent.dispose();
  });
  it('allows repeated identical tool calls until the model completes', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-progress-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await import('node:fs/promises').then(({ mkdir }) => mkdir(workspace));
    await writeFile(join(workspace, 'input.txt'), 'unchanged\n');
    const agent = await createMarAgent(
      {
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: home, workspace }),
        models: [model]
      },
      () => new NoProgressAdapter()
    );
    const handle = (await agent.createSession({ workspace, title: 'No progress' })).run({
      prompt: 'loop'
    });
    const events: import('../../src/index.js').AgentEvent[] = [];
    for await (const event of handle) events.push(event);
    const result = await handle.result();
    expect(result).toMatchObject({ status: 'completed', finalAnswer: 'repeated checks complete' });
    expect(events.filter((event) => event.type === 'tool.completed')).toHaveLength(3);
    expect(events.some((event) => event.type === 'execution.failed')).toBe(false);
    await agent.dispose();
  });
  it('persists every repeated batched tool result so the session can continue', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-progress-batch-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await import('node:fs/promises').then(({ mkdir }) => mkdir(workspace));
    await Promise.all([
      writeFile(join(workspace, 'first.txt'), 'first\n'),
      writeFile(join(workspace, 'second.txt'), 'second\n')
    ]);
    const looping = new BatchedNoProgressAdapter();
    const recovered = new HistoryAdapter();
    let adapter: ModelAdapter = looping;
    const agent = await createMarAgent(
      {
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: home, workspace }),
        models: [model]
      },
      () => adapter
    );
    const session = await agent.createSession({ workspace, title: 'Batch no progress' });
    await expect(session.run({ prompt: 'loop' }).result()).resolves.toMatchObject({
      status: 'completed',
      finalAnswer: 'batched checks complete'
    });

    const store = await JsonlSessionStore.open(home);
    await store.append(session.id, {
      type: 'model.context',
      payload: {
        role: 'provider',
        content: '',
        provider: 'OPENAI_RESPONSES',
        providerModelId: model.id,
        item: {
          id: 'legacy-provider-call',
          type: 'function_call',
          call_id: 'legacy-orphan',
          name: 'read',
          arguments: '{}'
        }
      }
    });
    await store.append(session.id, {
      type: 'model.context',
      payload: {
        role: 'tool_call',
        callId: 'legacy-orphan',
        name: 'read',
        arguments: { reads: [{ path: 'missing.txt' }] },
        content: ''
      }
    });
    await store.close();

    adapter = recovered;
    await expect(session.run({ prompt: 'continue' }).result()).resolves.toMatchObject({
      status: 'completed',
      finalAnswer: 'answer-1'
    });
    const restored = recovered.requests[0]?.messages ?? [];
    const toolCallIds = restored
      .filter((message) => message.role === 'tool_call')
      .map((message) => message.callId);
    const toolResultIds = restored
      .filter((message) => message.role === 'tool')
      .map((message) => message.callId);
    expect(toolCallIds).toHaveLength(6);
    expect(toolResultIds).toEqual(toolCallIds);
    await agent.dispose();
  });
  it('returns safe tool errors to the model and allows a corrected call', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-tool-recovery-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await import('node:fs/promises').then(({ mkdir }) => mkdir(workspace));
    await writeFile(join(workspace, 'input.txt'), 'before\n');
    const adapter = new ToolRecoveryAdapter();
    const agent = await createMarAgent(
      {
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: home, workspace }),
        models: [model]
      },
      () => adapter
    );
    const session = await agent.createSession({ workspace, title: 'Tool correction' });
    const handle = session.run({
      prompt: 'fix it'
    });
    const events = [];
    for await (const event of handle) events.push(event);
    expect(await handle.result()).toMatchObject({ status: 'completed', finalAnswer: 'recovered' });
    expect(adapter.requests[1]?.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: 'tool',
          callId: 'patch-1',
          content: expect.stringContaining('MAR_AGENT_TOOL_INPUT_INVALID')
        })
      ])
    );
    expect(
      adapter.requests[1]?.messages.find(
        (message) => message.role === 'tool' && message.callId === 'patch-1'
      )?.content
    ).not.toContain('"retryable":true');
    expect(adapter.requests[2]?.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: 'tool',
          callId: 'patch-2',
          content: expect.stringContaining('"operation":"modified"')
        })
      ])
    );
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'tool.failed',
          toolName: 'apply_patch',
          code: 'MAR_AGENT_TOOL_INPUT_INVALID'
        }),
        expect.objectContaining({
          type: 'tool.completed',
          toolName: 'apply_patch',
          truncated: false,
          data: {
            files: [
              {
                path: 'input.txt',
                operation: 'modified',
                addedLines: 1,
                deletedLines: 1
              }
            ],
            totals: { files: 1, addedLines: 1, deletedLines: 1 }
          }
        })
      ])
    );
    expect(
      await import('node:fs/promises').then(({ readFile }) =>
        readFile(join(workspace, 'input.txt'), 'utf8')
      )
    ).toBe('after\n');
    await agent.dispose();
    const catalog = await openAgentSessionCatalog({ homeDirectory: home });
    const history = await catalog.history(session.id);
    expect(history.entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'event',
          event: expect.objectContaining({
            type: 'tool.completed',
            toolName: 'apply_patch',
            data: expect.objectContaining({
              files: [expect.objectContaining({ path: 'input.txt', operation: 'modified' })]
            })
          })
        })
      ])
    );
    await catalog.close();
  });
  it('avoids duplicating exec streams while retaining the complete live event and context', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-exec-persistence-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await import('node:fs/promises').then(({ mkdir }) => mkdir(workspace));
    const adapter = new ExecPersistenceAdapter();
    const agent = await createMarAgent(
      {
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: home, workspace }),
        models: [model]
      },
      () => adapter
    );
    const session = await agent.createSession({ workspace, title: 'Exec persistence' });
    const handle = session.run({ prompt: 'run it' });
    const events = [];
    for await (const event of handle) events.push(event);
    expect(await handle.result()).toMatchObject({ status: 'completed', finalAnswer: 'done' });
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'tool.completed',
          toolName: 'run_command',
          data: expect.objectContaining({ stdout: 'persisted-output', stderr: '' })
        })
      ])
    );
    expect(adapter.requests[1]?.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: 'tool',
          callId: 'exec-1',
          content: expect.stringContaining('persisted-output')
        })
      ])
    );
    await agent.dispose();

    const store = await JsonlSessionStore.open(home);
    const records = await store.read(session.id);
    const completed = records.find(
      (record) => record.type === 'tool.completed' && record.payload.toolName === 'run_command'
    );
    expect(completed?.payload).toMatchObject({
      type: 'tool.completed',
      toolName: 'run_command',
      data: expect.objectContaining({
        status: 'completed',
        exitCode: 0,
        stdoutBytes: 16,
        stderrBytes: 0
      })
    });
    expect(completed?.payload.data).not.toHaveProperty('stdout');
    expect(completed?.payload.data).not.toHaveProperty('stderr');
    expect(records).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'model.context',
          payload: expect.objectContaining({
            role: 'tool',
            callId: 'exec-1',
            content: expect.stringContaining('persisted-output')
          })
        })
      ])
    );
    await store.close();
  });
  it('separates complete live exec data from truncated event and model previews', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-exec-preview-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await import('node:fs/promises').then(({ mkdir }) => mkdir(workspace));
    const adapter = new LargeExecPreviewAdapter();
    const agent = await createMarAgent(
      {
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: home, workspace }),
        models: [model]
      },
      () => adapter
    );
    const session = await agent.createSession({ workspace, title: 'Exec preview' });
    const handle = session.run({ prompt: 'run it' });
    const events = [];
    for await (const event of handle) events.push(event);
    expect(await handle.result()).toMatchObject({ status: 'completed', finalAnswer: 'done' });
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'tool.completed',
          toolName: 'run_command',
          callId: 'large-exec-preview',
          summary: expect.stringMatching(/^.{2000}$/u),
          truncated: true,
          data: expect.objectContaining({
            stdout: 'out\n'.repeat(7_000),
            stderr: 'err\n'.repeat(7_000),
            truncated: false,
            stdoutDroppedBytes: 0,
            stderrDroppedBytes: 0
          })
        })
      ])
    );
    expect(adapter.requests[1]?.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: 'tool',
          callId: 'large-exec-preview',
          content: expect.stringContaining('<stderr>')
        })
      ])
    );
    const modelContent = adapter.requests[1]?.messages.find(
      (message) => message.role === 'tool' && message.callId === 'large-exec-preview'
    )?.content;
    expect(modelContent).toContain('<stdout>out');
    expect(modelContent).toContain('...[middle omitted]...');
    expect(modelContent).not.toMatch(/original token count|Total output lines/u);
    expect(JSON.parse(modelContent!.split('\n')[0]!)).toEqual({ exitCode: 0, fragment: true });
    expect(Buffer.byteLength(modelContent!)).toBeLessThanOrEqual(40000);
    expect(modelContent).not.toContain('out\n'.repeat(7_000));
    expect(modelContent).not.toContain('err\n'.repeat(7_000));
    await agent.dispose();
  });
  it('automatically compacts prior history from persisted provider usage', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-auto-compact-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await import('node:fs/promises').then(({ mkdir }) => mkdir(workspace));
    await writeFile(join(workspace, 'AGENTS.md'), 'CURRENT_COMPACT_RULE');
    const imageBase64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const pendingImageBase64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC';
    const smallModel = {
      ...model,
      protocol: 'OPENAI_RESPONSES' as const,
      hostedWebSearch: true,
      contextWindowTokens: 10_000,
      maxOutputTokens: 1_000,
      inputCapabilities: ['TEXT', 'IMAGE'] as const,
      reasoningEfforts: ['medium', 'high'],
      defaultReasoningEffort: 'medium'
    };
    const adapter = new PersistedUsageAdapter(smallModel, 100);
    const host = new LocalAgentHost({ homeDirectory: home, workspace });
    const agent = await createMarAgent(
      {
        mode: 'normal',
        host,
        models: [smallModel]
      },
      () => adapter
    );
    const session = await agent.createSession({ workspace, title: 'Automatic compact' });
    expect(
      (
        await session
          .run({
            prompt: 'first',
            images: [{ name: 'historical.png', mimeType: 'image/png', dataBase64: imageBase64 }]
          })
          .result()
      ).status
    ).toBe('completed');
    adapter.reportedContextTokens = 9_200;
    const seededUsageStore = await JsonlSessionStore.open(home);
    await seededUsageStore.append(session.id, {
      type: 'usage.updated',
      payload: { type: 'usage.updated', inputTokens: 9_200, contextInputTokens: 9_200 }
    });
    await seededUsageStore.close();
    const handle = session.run({
      prompt: 'continue',
      reasoningEffort: 'high',
      images: [{ name: 'current.png', mimeType: 'image/png', dataBase64: pendingImageBase64 }]
    });
    const events = [];
    for await (const event of handle) events.push(event);
    expect(await handle.result()).toMatchObject({
      status: 'completed',
      finalAnswer: 'continued from persisted usage'
    });
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'context.compacting' }),
        expect.objectContaining({ type: 'context.compacted' })
      ])
    );
    const compacting = events.find((event) => event.type === 'context.compacting');
    const compacted = events.find((event) => event.type === 'context.compacted');
    expect(compacted).toMatchObject({ compactionId: compacting?.compactionId });
    expect(compacted).not.toHaveProperty('summary');
    expect(adapter.requests.some((request) => request.toolChoice === 'none')).toBe(true);
    const compactRequest = adapter.requests.find((request) => request.toolChoice === 'none');
    expect(compactRequest?.tools.map((tool) => tool.name)).toContain('read');
    expect(compactRequest?.system).not.toContain('Textual Continuation IR');
    expect(compactRequest?.messages.at(-1)?.content).toContain(
      'Write a complete, self-contained handoff'
    );
    expect(compactRequest?.toolChoice).toBe('none');
    expect(compactRequest?.reasoningEffort).toBe('high');
    expect(compactRequest?.images).toBeUndefined();
    expect(compactRequest?.messages.flatMap(({ images }) => images ?? [])).toEqual([
      expect.objectContaining({ dataBase64: imageBase64 })
    ]);
    expect(compactRequest?.messages).toEqual(
      expect.arrayContaining([expect.objectContaining({ contextKind: 'environment' })])
    );
    expect(compactRequest?.messages).toEqual(
      expect.arrayContaining([expect.objectContaining({ content: 'first' })])
    );
    expect(
      compactRequest?.messages.filter((message) => message.content.includes('CURRENT_COMPACT_RULE'))
    ).toHaveLength(1);
    const normalRequests = adapter.requests.filter((request) => request.toolChoice !== 'none');
    expect(normalRequests).toHaveLength(2);
    const requestPrefix = normalRequests[0]!.messages.filter(
      (message) => message.contextKind !== 'private'
    );
    expect(compactRequest!.messages.slice(0, requestPrefix.length)).toEqual(requestPrefix);
    expect(
      normalRequests[1]!.messages.filter((message) =>
        message.content.includes('CURRENT_COMPACT_RULE')
      )
    ).toHaveLength(1);
    expect(
      normalRequests[1]?.messages.filter((message) => message.contextKind === 'environment')
    ).toEqual([
      expect.objectContaining({
        role: 'user',
        content: expect.stringContaining(`<cwd>${workspace}</cwd>`)
      })
    ]);
    expect(normalRequests[1]?.images).toBeUndefined();
    expect(normalRequests[1]?.messages.flatMap((message) => message.images ?? [])).toMatchObject([
      { mimeType: 'image/png', dataBase64: pendingImageBase64 }
    ]);
    await agent.dispose();
    const store = await JsonlSessionStore.open(home);
    expect(await store.read(session.id)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'compact.completed',
          payload: expect.objectContaining({
            boundarySequence: expect.any(Number),
            automatic: true,
            environment: expect.objectContaining({ workspace, platform: process.platform })
          })
        })
      ])
    );
    await store.close();
  });
  it('retries automatic native compaction with bounded text evidence on provider overflow', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-auto-compact-fallback-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await mkdir(workspace);
    const compactModel = {
      ...model,
      contextWindowTokens: 9_000,
      maxOutputTokens: 1_000
    };
    const adapter = new CompactOverflowFallbackAdapter(compactModel);
    const agent = await createMarAgent(
      {
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: home, workspace }),
        models: [compactModel]
      },
      () => adapter
    );
    const session = await agent.createSession({ workspace });
    await session.run({ prompt: 'seed' }).result();
    expect(await session.run({ prompt: 'continue' }).result()).toMatchObject({
      status: 'completed',
      finalAnswer: 'continued after fallback'
    });
    const compactRequests = adapter.requests.filter((request) => request.toolChoice === 'none');
    expect(compactRequests).toHaveLength(2);
    expect(compactRequests[0]?.messages.length).toBeGreaterThan(2);
    expect(baseMessages(compactRequests[1]!)).toHaveLength(2);
    expect(compactRequests[1]?.messages[0]?.content).toContain('Compaction focus');
    await agent.dispose();
  });
  it('uses authoritative Provider usage for automatic native compaction when the local estimate overflows', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-auto-compact-provider-fit-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await mkdir(workspace);
    const compactModel = { ...model, contextWindowTokens: 20_000, maxOutputTokens: 1_000 };
    const adapter = new CalibratedNativeCompactAdapter(compactModel, true);
    const agent = await createMarAgent(
      {
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: home, workspace }),
        models: [compactModel]
      },
      () => adapter
    );
    const session = await agent.createSession({ workspace });
    await session.run({ prompt: 'seed' }).result();
    expect(await session.run({ prompt: 'continue' }).result()).toMatchObject({
      status: 'completed',
      finalAnswer: 'continued after calibrated compact'
    });
    const compactRequest = adapter.requests.find((request) => request.toolChoice === 'none');
    expect(compactRequest?.messages.length).toBeGreaterThan(2);
    expect(JSON.stringify(compactRequest)).toContain('🌐tool-evidence');
    await agent.dispose();
  });
  it('keeps native compaction when only tool results were appended after Provider usage', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-auto-compact-tool-delta-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await mkdir(workspace);
    await writeFile(join(workspace, 'small.txt'), 'small append-only tool evidence\n');
    const compactModel = { ...model, contextWindowTokens: 19_500, maxOutputTokens: 1_000 };
    const adapter = new AppendOnlyToolCompactAdapter(compactModel);
    const agent = await createMarAgent(
      {
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: home, workspace }),
        models: [compactModel]
      },
      () => adapter
    );
    const session = await agent.createSession({ workspace, title: 'Append-only compact' });
    expect(await session.run({ prompt: 'read the small file' }).result()).toMatchObject({
      status: 'completed',
      finalAnswer: 'continued after append-only tool compact'
    });
    const compactRequest = adapter.requests.find((request) => request.toolChoice === 'none');
    expect(compactRequest).toBeDefined();
    expect(compactRequest!.messages.length).toBeGreaterThan(2);
    expect(JSON.stringify(compactRequest)).toContain('small append-only tool evidence');
    expect(JSON.stringify(compactRequest)).not.toContain('execution_guidance');
    const requestAfterCompact = adapter.requests.at(-1);
    expect(requestAfterCompact?.toolChoice).not.toBe('none');
    expect(JSON.stringify(requestAfterCompact)).not.toContain('execution_guidance');
    const store = await JsonlSessionStore.open(home);
    expect(JSON.stringify(await store.read(session.id))).not.toContain('execution_guidance');
    await store.close();
    await agent.dispose();
  });
  it('returns malformed model tool arguments to the model instead of terminating execution', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-malformed-tool-recovery-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await import('node:fs/promises').then(({ mkdir }) => mkdir(workspace));
    const adapter = new MalformedToolRecoveryAdapter();
    const agent = await createMarAgent(
      {
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: home, workspace }),
        models: [model]
      },
      () => adapter
    );
    const session = await agent.createSession({ workspace, title: 'Malformed tool correction' });
    const handle = session.run({ prompt: 'inspect it' });
    const events = [];
    for await (const event of handle) events.push(event);

    expect(await handle.result()).toMatchObject({ status: 'completed', finalAnswer: 'corrected' });
    expect(adapter.requests[1]?.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ role: 'tool_call', callId: 'malformed-1', arguments: {} }),
        expect.objectContaining({
          role: 'tool',
          callId: 'malformed-1',
          content: expect.stringContaining('MAR_AGENT_TOOL_INPUT_INVALID')
        })
      ])
    );
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'tool.failed',
          toolName: 'read',
          callId: 'malformed-1',
          code: 'MAR_AGENT_TOOL_INPUT_INVALID'
        })
      ])
    );
    expect(events).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'execution.failed',
          code: 'MAR_AGENT_MODEL_PROTOCOL_ERROR'
        })
      ])
    );
    await agent.dispose();
  });
});
