import {
  homes,
  modelServers,
  model,
  CalibratedNativeCompactAdapter,
  CompactOverflowFallbackAdapter,
  PersistedUsageAdapter
} from './support/runtime-fixture.js';
import { activeSessionDirectory } from '../support/jsonl-session-path.js';
import { baseMessages, effectiveInstructions } from './support/model-context.js';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { waitForNewChild } from './support/subagent-wait.js';
import { LocalAgentHost, type HostSessionResourceSnapshot } from '../../src/host.js';
import { AgentError, type Agent, type AgentModelConfiguration } from '../../src/index.js';
import { AnthropicMessagesAdapter } from '../../src/model/anthropic-messages.js';
import { createAgentWithAdapter as createMarAgent } from '../../src/sdk/agent.js';
import { createSubagentExtension } from '../../extensions/subagent/src/index.js';
import {
  type ModelAdapter,
  type ModelEvent,
  type ModelRequest
} from '../../src/model/contracts.js';
import { JsonlSessionStore } from '../../src/session/store/index.js';
import { countModelTokens } from '../../src/runtime/token-budget.js';
class StaticResourceHost extends LocalAgentHost {
  override async listSessionResources(): Promise<HostSessionResourceSnapshot> {
    return {
      processes: [
        {
          processId: 'retained-process',
          status: 'running',
          command: 'long-running-command',
          cwd: '/workspace'
        }
      ]
    };
  }
}
class SubagentModelAdapter implements ModelAdapter {
  readonly configuration = model;
  constructor(
    readonly requests: ModelRequest[] = [],
    readonly requestedReasoningEffort?: () => string | undefined
  ) {}
  async *start(request: ModelRequest): AsyncIterable<ModelEvent> {
    this.requests.push(request);
    const child = effectiveInstructions(request).includes('delegated subagent');
    const wait = !child && waitForNewChild(request);
    if (wait) {
      yield wait;
      yield { type: 'completed', reason: 'tool_use' };
      return;
    }
    const lastToolResult = request.messages.findLast((message) => message.role === 'tool');
    if (!child && !lastToolResult) {
      yield {
        type: 'client_tool.call',
        callId: 'list-models',
        name: 'agent_list',
        arguments: { scope: 'profile' }
      };
      yield { type: 'completed', reason: 'tool_use' };
      return;
    }
    if (!child && lastToolResult?.name === 'agent_list') {
      const reasoningEffort = this.requestedReasoningEffort?.();
      yield {
        type: 'client_tool.call',
        callId: 'parent-task',
        name: 'agent_start',
        arguments: {
          title: 'Inspect input',
          description: 'Inspect input',
          content: 'Read input.txt',
          role: 'explore',
          modelId: 'review',
          ...(reasoningEffort === undefined ? {} : { effort: reasoningEffort })
        }
      };
      yield { type: 'completed', reason: 'tool_use' };
      return;
    }
    yield {
      type: 'text.completed',
      itemId: child ? 'child-final' : 'parent-final',
      text: child ? 'child done' : 'parent done'
    };
    yield { type: 'completed', reason: 'completed' };
  }
}
class CompactAdapter implements ModelAdapter {
  readonly requests: ModelRequest[] = [];
  constructor(
    readonly configuration: AgentModelConfiguration,
    private readonly initialAnswerCharacters = 400
  ) {}
  async *start(request: ModelRequest): AsyncIterable<ModelEvent> {
    this.requests.push(request);
    const text =
      request.toolChoice === 'none'
        ? 'short summary'
        : this.requests.length === 1
          ? 'x'.repeat(this.initialAnswerCharacters)
          : 'continued';
    yield { type: 'text.completed', itemId: 'message', text };
    yield { type: 'completed', reason: 'completed' };
  }
}
class StaleUsageCompactAdapter implements ModelAdapter {
  readonly requests: ModelRequest[] = [];
  constructor(readonly configuration: AgentModelConfiguration) {}
  async *start(request: ModelRequest): AsyncIterable<ModelEvent> {
    this.requests.push(request);
    if (request.toolChoice === 'none') {
      yield { type: 'text.completed', itemId: 'summary', text: 'bounded stale summary' };
      yield { type: 'completed', reason: 'completed' };
      return;
    }
    const latestContent = baseMessages(request).at(-1)?.content;
    yield {
      type: 'text.completed',
      itemId: 'answer',
      text: `${latestContent ?? 'title'}:${'stale-evidence'.repeat(4_000)}`
    };
    if (latestContent === 'first') {
      yield {
        type: 'usage',
        usage: {
          inputTokens: 7_000,
          contextInputTokens: 7_000,
          outputTokens: 500
        }
      };
    }
    yield { type: 'completed', reason: 'completed' };
  }
}
class MidExecutionCompactAdapter implements ModelAdapter {
  readonly requests: ModelRequest[] = [];
  compacted = false;
  normalCalls = 0;
  constructor(readonly configuration: AgentModelConfiguration) {}
  async *start(request: ModelRequest): AsyncIterable<ModelEvent> {
    this.requests.push(request);
    if (request.toolChoice === 'none') {
      this.compacted = true;
      yield { type: 'text.completed', itemId: 'summary', text: 'bounded exploration summary' };
      yield { type: 'completed', reason: 'completed' };
      return;
    }
    this.normalCalls++;
    if (this.normalCalls === 1) {
      yield {
        type: 'client_tool.call',
        callId: 'large-read',
        name: 'read',
        arguments: { reads: [{ path: 'large.txt' }] }
      };
      yield {
        type: 'usage',
        usage: { inputTokens: 11_000, contextInputTokens: 11_000, outputTokens: 20 }
      };
      yield { type: 'completed', reason: 'tool_use' };
      return;
    }
    yield {
      type: 'text.completed',
      itemId: 'answer',
      text: this.compacted ? 'continued after compact' : 'continued without compact'
    };
    yield { type: 'completed', reason: 'completed' };
  }
}
class ProviderUsageAdapter implements ModelAdapter {
  readonly requests: ModelRequest[] = [];
  constructor(
    readonly configuration: AgentModelConfiguration,
    private readonly reportedContextTokens = 1_000
  ) {}
  async *start(request: ModelRequest): AsyncIterable<ModelEvent> {
    this.requests.push(request);
    if (request.toolChoice === 'none') {
      yield { type: 'text.completed', itemId: 'summary', text: 'unexpected summary' };
      yield { type: 'completed', reason: 'completed' };
      return;
    }
    if (this.requests.filter((entry) => entry.toolChoice !== 'none').length === 1) {
      yield {
        type: 'client_tool.call',
        callId: 'calibrated-read',
        name: 'read',
        arguments: { reads: [{ path: 'calibrated.txt' }] }
      };
      yield {
        type: 'usage',
        usage: {
          inputTokens: this.reportedContextTokens,
          contextInputTokens: this.reportedContextTokens,
          outputTokens: 20
        }
      };
      yield { type: 'completed', reason: 'tool_use' };
      return;
    }
    yield { type: 'text.completed', itemId: 'answer', text: 'continued from calibrated usage' };
    yield { type: 'completed', reason: 'completed' };
  }
}
class PostCompactUsageAdapter implements ModelAdapter {
  readonly requests: ModelRequest[] = [];
  private normalCalls = 0;
  constructor(readonly configuration: AgentModelConfiguration) {}
  async *start(request: ModelRequest): AsyncIterable<ModelEvent> {
    this.requests.push(request);
    if (request.toolChoice === 'none') {
      yield { type: 'text.completed', itemId: 'summary', text: 'post compact summary' };
      yield { type: 'completed', reason: 'completed' };
      return;
    }
    this.normalCalls++;
    yield { type: 'text.completed', itemId: 'answer', text: `answer-${this.normalCalls}` };
    yield {
      type: 'usage',
      usage: { inputTokens: 8_200, contextInputTokens: 8_200, outputTokens: 20 }
    };
    yield { type: 'completed', reason: 'completed' };
  }
}
class ResetUsageAdapter implements ModelAdapter {
  readonly requests: ModelRequest[] = [];
  readonly configuration: AgentModelConfiguration;
  constructor(configuration: AgentModelConfiguration) {
    this.configuration = configuration;
  }
  async *start(request: ModelRequest): AsyncIterable<ModelEvent> {
    this.requests.push(request);
    if (request.toolChoice === 'none') {
      yield { type: 'text.completed', itemId: 'summary', text: 'unexpected summary' };
      yield { type: 'completed', reason: 'completed' };
      return;
    }
    const normalCall = this.requests.filter((entry) => entry.toolChoice !== 'none').length;
    if (normalCall === 1) {
      yield {
        type: 'client_tool.call',
        callId: 'first',
        name: 'read',
        arguments: { reads: [{ path: 'first.txt' }] }
      };
      yield { type: 'usage', usage: { inputTokens: 27_000, contextInputTokens: 27_000 } };
      yield { type: 'usage', usage: { inputTokens: 0, contextInputTokens: 0 } };
      yield { type: 'completed', reason: 'tool_use' };
      return;
    }
    yield { type: 'text.completed', itemId: 'answer', text: 'continued after zero usage' };
    yield { type: 'completed', reason: 'completed' };
  }
}
class ContextOverflowAdapter implements ModelAdapter {
  readonly requests: ModelRequest[] = [];
  private normalCalls = 0;
  constructor(
    readonly configuration: AgentModelConfiguration,
    private readonly overflowAfterCompaction = false,
    private readonly overflowCode = 'context_length_exceeded',
    private readonly overflowMessage = 'The request exceeds the context window.',
    private readonly overflowStatus?: number
  ) {}
  async *start(request: ModelRequest): AsyncIterable<ModelEvent> {
    this.requests.push(request);
    if (request.toolChoice === 'none') {
      yield { type: 'text.completed', itemId: 'summary', text: 'overflow recovery summary' };
      yield { type: 'completed', reason: 'completed' };
      return;
    }
    this.normalCalls++;
    if (this.normalCalls === 1) {
      yield { type: 'text.completed', itemId: 'seed', text: 'seeded' };
      yield { type: 'completed', reason: 'completed' };
      return;
    }
    if (this.normalCalls === 2 || this.overflowAfterCompaction)
      throw new (await import('../../src/error.js')).AgentError(
        this.overflowCode,
        this.overflowMessage,
        this.overflowStatus === undefined ? {} : { details: { status: this.overflowStatus } }
      );
    yield { type: 'text.completed', itemId: 'answer', text: 'continued after overflow compact' };
    yield { type: 'completed', reason: 'completed' };
  }
}
class PartialOutputOverflowAdapter implements ModelAdapter {
  readonly requests: ModelRequest[] = [];
  readonly configuration = model;
  async *start(request: ModelRequest): AsyncIterable<ModelEvent> {
    this.requests.push(request);
    yield { type: 'text.delta', itemId: 'partial', phase: 'final_answer', delta: 'partial' };
    throw new (await import('../../src/error.js')).AgentError(
      'context_length_exceeded',
      'The request exceeds the context window.'
    );
  }
}
class EmptyCompletedAdapter implements ModelAdapter {
  readonly configuration = model;
  readonly requests: ModelRequest[] = [];
  async *start(request: ModelRequest): AsyncIterable<ModelEvent> {
    this.requests.push(request);
    if (request.retryState) request.retryState.retryDelayMs = 0;
    yield {
      type: 'usage',
      usage: { inputTokens: 0, contextInputTokens: 0, outputTokens: 0 }
    };
    yield { type: 'completed', reason: 'completed' };
  }
}
class TruncatedAnswerAdapter implements ModelAdapter {
  readonly requests: ModelRequest[] = [];
  constructor(readonly configuration: AgentModelConfiguration) {}
  async *start(request: ModelRequest): AsyncIterable<ModelEvent> {
    this.requests.push(request);
    yield { type: 'text.completed', itemId: 'partial', text: 'partial response' };
    yield {
      type: 'usage',
      usage: { inputTokens: 29_000, contextInputTokens: 29_000, outputTokens: 8 }
    };
    yield { type: 'completed', reason: 'max_output' };
  }
}
class IncompleteToolMaxOutputAdapter implements ModelAdapter {
  readonly requests: ModelRequest[] = [];
  readonly configuration = model;
  async *start(request: ModelRequest): AsyncIterable<ModelEvent> {
    this.requests.push(request);
    yield {
      type: 'client_tool.call',
      callId: 'incomplete-read',
      name: 'read',
      arguments: {},
      argumentError: 'Tool arguments are invalid JSON.'
    };
    yield { type: 'completed', reason: 'max_output' };
  }
}
class CompleteToolMaxOutputAdapter implements ModelAdapter {
  readonly requests: ModelRequest[] = [];
  readonly configuration = model;
  constructor(private readonly provideFinalAnswer = true) {}
  async *start(request: ModelRequest): AsyncIterable<ModelEvent> {
    this.requests.push(request);
    if (request.retryState) request.retryState.retryDelayMs = 0;
    if (this.requests.length === 1) {
      yield { type: 'text.completed', itemId: 'partial', text: 'truncated before the tool result' };
      yield {
        type: 'client_tool.call',
        callId: 'sleep',
        name: 'sleep',
        arguments: { durationMs: 1 }
      };
      yield { type: 'completed', reason: 'max_output' };
      return;
    }
    if (this.provideFinalAnswer)
      yield { type: 'text.completed', itemId: 'answer', text: 'completed after tool round' };
    yield { type: 'completed', reason: 'completed' };
  }
}
class ModelSwitchOverflowAdapter implements ModelAdapter {
  readonly requests: ModelRequest[] = [];
  private overflowPending = true;
  constructor(readonly configuration: AgentModelConfiguration) {}
  async *start(request: ModelRequest): AsyncIterable<ModelEvent> {
    this.requests.push(request);
    if (request.toolChoice === 'none') {
      yield { type: 'text.completed', itemId: 'summary', text: 'switched model summary' };
      yield { type: 'completed', reason: 'completed' };
      return;
    }
    if (this.overflowPending) {
      this.overflowPending = false;
      throw new (await import('../../src/error.js')).AgentError(
        'context_length_exceeded',
        'The switched model has a smaller context window.'
      );
    }
    yield { type: 'text.completed', itemId: 'answer', text: 'continued on switched model' };
    yield { type: 'completed', reason: 'completed' };
  }
}

describe('agent runtime', () => {
  it('compacts before the next model round after fresh high usage, not at turn end', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-post-compact-usage-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await import('node:fs/promises').then(({ mkdir }) => mkdir(workspace));
    const compactModel = { ...model, contextWindowTokens: 9_000, maxOutputTokens: 1_000 };
    const adapter = new PostCompactUsageAdapter(compactModel);
    const agent = await createMarAgent(
      {
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: home, workspace }),
        models: [compactModel]
      },
      () => adapter
    );
    const session = await agent.createSession({ workspace, title: 'Post compact usage' });
    const requestOrder = () => adapter.requests.map((request) => request.toolChoice ?? 'run');
    expect(await session.run({ prompt: 'first' }).result()).toMatchObject({ status: 'completed' });
    expect(requestOrder()).toEqual(['run']);
    expect(await session.run({ prompt: 'second' }).result()).toMatchObject({ status: 'completed' });
    expect(requestOrder()).toEqual(['run', 'none', 'run']);
    expect(await session.run({ prompt: 'third' }).result()).toMatchObject({ status: 'completed' });
    expect(requestOrder()).toEqual(['run', 'none', 'run', 'none', 'run']);
    await agent.dispose();
  });
  it('treats max output as a separate provider limit instead of consuming the input window', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-output-limit-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await import('node:fs/promises').then(({ mkdir }) => mkdir(workspace));
    const largeOutputModel = { ...model, contextWindowTokens: 20_000, maxOutputTokens: 18_000 };
    const adapter = new CompactAdapter(largeOutputModel);
    const agent = await createMarAgent(
      {
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: home, workspace }),
        models: [largeOutputModel]
      },
      () => adapter
    );
    const session = await agent.createSession({ workspace, title: 'Separate output limit' });
    expect((await session.run({ prompt: 'answer briefly' }).result()).status).toBe('completed');
    expect(adapter.requests.some((request) => request.toolChoice === 'none')).toBe(false);
    await agent.dispose();
  });
  it('bounds a large tool result and compacts before the next model round', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-mid-compact-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await import('node:fs/promises').then(({ mkdir }) => mkdir(workspace));
    await writeFile(join(workspace, 'AGENTS.md'), 'MID_COMPACT_RULE');
    await writeFile(join(workspace, 'large.txt'), `${'x'.repeat(500)}\n`.repeat(200));
    const constrainedModel = { ...model, contextWindowTokens: 12_000, maxOutputTokens: 1_000 };
    const adapter = new MidExecutionCompactAdapter(constrainedModel);
    const agent = await createMarAgent(
      {
        mode: 'normal',
        host: new StaticResourceHost({ homeDirectory: home, workspace }),
        models: [constrainedModel]
      },
      () => adapter
    );
    const session = await agent.createSession({ workspace, title: 'Mid execution compact' });
    const handle = session.run({ prompt: 'inspect the large file only as far as useful' });
    const events = [];
    for await (const event of handle) events.push(event);
    expect(await handle.result()).toMatchObject({
      status: 'completed',
      finalAnswer: 'continued after compact'
    });
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'tool.completed', truncated: true }),
        expect.objectContaining({ type: 'context.compacted' })
      ])
    );
    expect(events.find((event) => event.type === 'context.compacted')).not.toHaveProperty(
      'summary'
    );
    const continuedRequest = adapter.requests.at(-1)!;
    expect(baseMessages(continuedRequest)).toHaveLength(4);
    expect(continuedRequest.messages[0]?.content).toContain(
      'replace all previously provided AGENTS.md instructions'
    );
    expect(continuedRequest.messages[0]?.content).toContain('MID_COMPACT_RULE');
    expect(continuedRequest.messages[1]?.content).toContain('processId: retained-process');
    expect(continuedRequest.messages[2]?.content).toContain(`<cwd>${workspace}</cwd>`);
    expect(continuedRequest.messages[3]).toMatchObject({ contextKind: 'summary' });
    expect(continuedRequest.messages[3]?.content.endsWith('\n\nbounded exploration summary')).toBe(
      true
    );
    const [dialogue, summary] = continuedRequest.messages[3]!.content.split('## History summary');
    expect(dialogue).toMatch(
      /<user received_at="[^"\n]+">inspect the large file only as far as useful<\/user>/
    );
    expect(summary).not.toContain('inspect the large file');
    const compactRequest = adapter.requests.find((request) => request.toolChoice === 'none')!;
    expect(JSON.stringify(compactRequest.messages)).toContain('inspect the large file');
    expect(JSON.stringify(compactRequest.messages)).not.toContain('<mar_environment>');
    expect(JSON.stringify(compactRequest.messages)).not.toContain('retained-process');
    expect(
      countModelTokens(compactRequest.system) +
        compactRequest.messages.reduce((sum, message) => sum + countModelTokens(message.content), 0)
    ).toBeLessThan(12_000);
    const store = await JsonlSessionStore.open(home);
    expect(JSON.stringify(await store.read(session.id))).not.toContain('retained-process');
    await store.close();
    await agent.dispose();
  });
  it('does not use an inflated local estimate when provider usage is below the threshold', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-usage-calibrated-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await import('node:fs/promises').then(({ mkdir }) => mkdir(workspace));
    await writeFile(join(workspace, 'calibrated.txt'), 'one two three four '.repeat(2_500));
    const calibratedModel = { ...model, contextWindowTokens: 30_000, maxOutputTokens: 1_000 };
    const adapter = new ProviderUsageAdapter(calibratedModel);
    const agent = await createMarAgent(
      {
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: home, workspace }),
        models: [calibratedModel]
      },
      () => adapter
    );
    const session = await agent.createSession({ workspace, title: 'Usage calibrated' });
    const handle = session.run({ prompt: 'alpha beta gamma delta '.repeat(6_000) });
    const events = [];
    for await (const event of handle) events.push(event);
    const result = await handle.result();
    expect(result).toMatchObject({
      status: 'completed',
      finalAnswer: 'continued from calibrated usage'
    });
    // A large rollout can move the preparation watermark, but only provider usage can trigger install.
    expect(events.some(({ type }) => type === 'context.compacted')).toBe(false);
    expect(
      adapter.requests.at(-1)!.messages.some(({ contextKind }) => contextKind === 'summary')
    ).toBe(false);
    await agent.dispose();
  });
  it('compacts at ninety percent based on provider usage alone', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-usage-threshold-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await import('node:fs/promises').then(({ mkdir }) => mkdir(workspace));
    await writeFile(join(workspace, 'calibrated.txt'), 'one two three four '.repeat(2_500));
    const calibratedModel = { ...model, contextWindowTokens: 30_000, maxOutputTokens: 1_000 };
    const adapter = new ProviderUsageAdapter(calibratedModel, 27_000);
    const agent = await createMarAgent(
      {
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: home, workspace }),
        models: [calibratedModel]
      },
      () => adapter
    );
    const session = await agent.createSession({ workspace, title: 'Usage threshold' });
    expect((await session.run({ prompt: 'inspect calibrated.txt' }).result()).status).toBe(
      'completed'
    );
    expect(adapter.requests.some((request) => request.toolChoice === 'none')).toBe(true);
    await agent.dispose();
  });
  it('treats an explicit zero provider usage as a fresh authoritative measurement', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-zero-usage-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await import('node:fs/promises').then(({ mkdir }) => mkdir(workspace));
    await writeFile(join(workspace, 'first.txt'), 'first');
    const zeroUsageModel = { ...model, contextWindowTokens: 30_000 };
    const adapter = new ResetUsageAdapter(zeroUsageModel);
    const agent = await createMarAgent(
      {
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: home, workspace }),
        models: [zeroUsageModel]
      },
      () => adapter
    );
    const session = await agent.createSession({ workspace, title: 'Zero usage' });
    expect(await session.run({ prompt: 'read both files' }).result()).toMatchObject({
      status: 'completed',
      finalAnswer: 'continued after zero usage'
    });
    expect(adapter.requests.some((request) => request.toolChoice === 'none')).toBe(false);
    expect(adapter.requests.filter((request) => request.toolChoice !== 'none')).toHaveLength(2);
    await agent.dispose();
  });
  it('compacts and replays once when the provider rejects an oversized context', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-overflow-recovery-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await import('node:fs/promises').then(({ mkdir }) => mkdir(workspace));
    const adapter = new ContextOverflowAdapter(model);
    const agent = await createMarAgent(
      {
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: home, workspace }),
        models: [model]
      },
      () => adapter
    );
    const session = await agent.createSession({ workspace, title: 'Overflow recovery' });
    await session.run({ prompt: 'seed history' }).result();
    const result = await session.run({ prompt: 'continue after overflow' }).result();
    expect(result).toMatchObject({
      status: 'completed',
      finalAnswer: 'continued after overflow compact'
    });
    expect(adapter.requests.filter((request) => request.toolChoice === 'none')).toHaveLength(1);
    await agent.dispose();
  });
  it('delivers a pending Skill again when a provider rejection triggers Compact', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-skill-overflow-recovery-'));
    homes.push(home);
    const directory = join(home, '.agents', 'skills', 'workflow');
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'SKILL.md'), 'Follow the overflow recovery workflow.');
    const host = new LocalAgentHost({ homeDirectory: home, workspace: home });
    const configured = { ...model, codeMode: false };
    const requests: ModelRequest[] = [];
    let normalRounds = 0;
    const agent = await createMarAgent({ mode: 'normal', host, models: [configured] }, () => ({
      configuration: configured,
      async *start(request): AsyncIterable<ModelEvent> {
        requests.push(request);
        if (request.toolChoice === 'none') {
          yield { type: 'text.completed', itemId: 'summary', text: 'Continue the task.' };
        } else if (++normalRounds === 1) {
          yield {
            type: 'client_tool.call',
            callId: 'load-workflow',
            name: 'skill_load',
            arguments: { name: 'workflow' }
          };
          yield { type: 'completed', reason: 'tool_use' };
          return;
        } else if (normalRounds === 2) {
          throw new AgentError(
            'context_length_exceeded',
            'The request exceeds the context window.'
          );
        } else {
          yield { type: 'text.completed', itemId: 'answer', text: 'Ready.' };
        }
        yield { type: 'completed', reason: 'completed' };
      }
    }));
    const skillBodies = (request: ModelRequest) =>
      request.messages.filter(
        (message) => message.contextualBlock?.id === 'runtime:loaded-skill:workflow'
      );
    try {
      const session = await agent.createSession({ workspace: home });
      expect(await session.run({ prompt: 'Load and follow the workflow.' }).result()).toMatchObject(
        { status: 'completed' }
      );
      const [initial, rejected, compact, replay] = requests;
      expect(requests).toHaveLength(4);
      expect(skillBodies(initial!)).toEqual([]);
      expect(skillBodies(rejected!)).toHaveLength(1);
      expect(compact?.toolChoice).toBe('none');
      expect(skillBodies(compact!)).toEqual([]);
      expect(skillBodies(replay!)).toEqual(skillBodies(rejected!));
    } finally {
      await agent.dispose();
    }
  });
  it('recovers when a compatible provider rejects an oversized message string', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-string-limit-recovery-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await import('node:fs/promises').then(({ mkdir }) => mkdir(workspace));
    const adapter = new ContextOverflowAdapter(model, false, 'string_above_max_length');
    const agent = await createMarAgent(
      {
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: home, workspace }),
        models: [model]
      },
      () => adapter
    );
    const session = await agent.createSession({ workspace, title: 'String limit recovery' });
    await session.run({ prompt: 'seed history' }).result();
    await expect(
      session.run({ prompt: 'continue after string limit' }).result()
    ).resolves.toMatchObject({
      status: 'completed',
      finalAnswer: 'continued after overflow compact'
    });
    expect(adapter.requests.some((request) => request.toolChoice === 'none')).toBe(true);
    await agent.dispose();
  });
  it('recovers an HTTP 413 as context overflow even without a provider-specific code', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-http-413-recovery-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await import('node:fs/promises').then(({ mkdir }) => mkdir(workspace));
    const adapter = new ContextOverflowAdapter(
      model,
      false,
      'invalid_request_error',
      'Request rejected.',
      413
    );
    const agent = await createMarAgent(
      {
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: home, workspace }),
        models: [model]
      },
      () => adapter
    );
    const session = await agent.createSession({ workspace, title: 'HTTP 413 recovery' });
    await session.run({ prompt: 'seed history' }).result();
    await expect(session.run({ prompt: 'continue' }).result()).resolves.toMatchObject({
      status: 'completed',
      finalAnswer: 'continued after overflow compact'
    });
    expect(adapter.requests.some((request) => request.toolChoice === 'none')).toBe(true);
    await agent.dispose();
  });
  it('recovers the K3-compatible 401 context-limit error shape', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-k3-context-recovery-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await import('node:fs/promises').then(({ mkdir }) => mkdir(workspace));
    const adapter = new ContextOverflowAdapter(
      model,
      false,
      '<nil>',
      'k3-256k supports only 256K context. (request id: test)',
      401
    );
    const agent = await createMarAgent(
      {
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: home, workspace }),
        models: [model]
      },
      () => adapter
    );
    const session = await agent.createSession({ workspace, title: 'K3 context recovery' });
    await session.run({ prompt: 'seed history' }).result();
    await expect(session.run({ prompt: 'continue' }).result()).resolves.toMatchObject({
      status: 'completed',
      finalAnswer: 'continued after overflow compact'
    });
    expect(adapter.requests.some((request) => request.toolChoice === 'none')).toBe(true);
    await agent.dispose();
  });
  it('does not apply the K3 context-limit compatibility rule outside HTTP 401', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-k3-context-status-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await import('node:fs/promises').then(({ mkdir }) => mkdir(workspace));
    const adapter = new ContextOverflowAdapter(
      model,
      false,
      '<nil>',
      'k3-256k supports only 256K context. (request id: test)',
      403
    );
    const agent = await createMarAgent(
      {
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: home, workspace }),
        models: [model]
      },
      () => adapter
    );
    const session = await agent.createSession({ workspace, title: 'K3 status boundary' });
    await session.run({ prompt: 'seed history' }).result();
    await expect(session.run({ prompt: 'continue' }).result()).resolves.toMatchObject({
      status: 'failed',
      errorCode: '<nil>'
    });
    expect(adapter.requests.some((request) => request.toolChoice === 'none')).toBe(false);
    await agent.dispose();
  });
  it('does not classify context wording on an unrelated provider error code', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-overflow-code-boundary-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await import('node:fs/promises').then(({ mkdir }) => mkdir(workspace));
    const adapter = new ContextOverflowAdapter(
      model,
      false,
      'authentication_error',
      'Access denied while validating the context window.',
      401
    );
    const agent = await createMarAgent(
      {
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: home, workspace }),
        models: [model]
      },
      () => adapter
    );
    const session = await agent.createSession({ workspace, title: 'Overflow code boundary' });
    await session.run({ prompt: 'seed history' }).result();
    await expect(session.run({ prompt: 'continue' }).result()).resolves.toMatchObject({
      status: 'failed',
      errorCode: 'authentication_error'
    });
    expect(adapter.requests.some((request) => request.toolChoice === 'none')).toBe(false);
    await agent.dispose();
  });
  it('does not misclassify rate limiting that mentions too many tokens as context overflow', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-overflow-exclusion-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await import('node:fs/promises').then(({ mkdir }) => mkdir(workspace));
    const adapter = new ContextOverflowAdapter(
      model,
      false,
      'invalid_request_error',
      'Rate limit: too many tokens requested per minute.'
    );
    const agent = await createMarAgent(
      {
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: home, workspace }),
        models: [model]
      },
      () => adapter
    );
    const session = await agent.createSession({ workspace, title: 'Overflow exclusion' });
    await session.run({ prompt: 'seed history' }).result();
    await expect(session.run({ prompt: 'continue' }).result()).resolves.toMatchObject({
      status: 'failed',
      errorCode: 'invalid_request_error'
    });
    expect(adapter.requests.some((request) => request.toolChoice === 'none')).toBe(false);
    await agent.dispose();
  });
  it('fails safely when the replay still exceeds the provider context window', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-overflow-terminal-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await import('node:fs/promises').then(({ mkdir }) => mkdir(workspace));
    const adapter = new ContextOverflowAdapter(model, true);
    const agent = await createMarAgent(
      {
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: home, workspace }),
        models: [model]
      },
      () => adapter
    );
    const session = await agent.createSession({ workspace, title: 'Overflow terminal' });
    await session.run({ prompt: 'seed history' }).result();
    await expect(session.run({ prompt: 'still too large' }).result()).resolves.toMatchObject({
      status: 'failed',
      errorCode: 'MAR_AGENT_CONTEXT_LIMIT'
    });
    expect(adapter.requests.filter((request) => request.toolChoice === 'none')).toHaveLength(1);
    await agent.dispose();
  });
  it('does not replay a context overflow after semantic output was emitted', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-overflow-after-output-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await import('node:fs/promises').then(({ mkdir }) => mkdir(workspace));
    const adapter = new PartialOutputOverflowAdapter();
    const agent = await createMarAgent(
      {
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: home, workspace }),
        models: [model]
      },
      () => adapter
    );
    const session = await agent.createSession({ workspace, title: 'Partial overflow' });
    await expect(session.run({ prompt: 'do not replay me' }).result()).resolves.toMatchObject({
      status: 'failed',
      errorCode: 'context_length_exceeded'
    });
    expect(adapter.requests).toHaveLength(1);
    await agent.dispose();
  });
  it('fails empty model completions after five attempts instead of reporting false success', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-empty-completion-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await import('node:fs/promises').then(({ mkdir }) => mkdir(workspace));
    const adapter = new EmptyCompletedAdapter();
    const agent = await createMarAgent(
      {
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: home, workspace }),
        models: [model]
      },
      () => adapter
    );
    const session = await agent.createSession({ workspace, title: 'Empty completion' });
    await expect(session.run({ prompt: 'answer me' }).result()).resolves.toMatchObject({
      status: 'failed',
      errorCode: 'MAR_AGENT_MODEL_OUTPUT_INCOMPLETE'
    });
    expect(adapter.requests).toHaveLength(5);
    await agent.dispose();
  });
  it('fails on a truncated answer without another request, even near the context limit', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-max-output-terminal-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await import('node:fs/promises').then(({ mkdir }) => mkdir(workspace));
    const compactModel = { ...model, contextWindowTokens: 30_000 };
    const adapter = new TruncatedAnswerAdapter(compactModel);
    const agent = await createMarAgent(
      {
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: home, workspace }),
        models: [compactModel]
      },
      () => adapter
    );
    const session = await agent.createSession({ workspace, title: 'Max output terminal' });

    const result = await session.run({ prompt: 'answer fully' }).result();
    expect(result).toMatchObject({
      status: 'failed',
      finalAnswer: '',
      errorCode: 'MAR_AGENT_MODEL_OUTPUT_INCOMPLETE'
    });
    expect(adapter.requests).toHaveLength(1);
    await agent.dispose();
  });
  it('fails on incomplete tool arguments without executing the call or requesting again', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-max-output-tool-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await import('node:fs/promises').then(({ mkdir }) => mkdir(workspace));
    const adapter = new IncompleteToolMaxOutputAdapter();
    const agent = await createMarAgent(
      {
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: home, workspace }),
        models: [model]
      },
      () => adapter
    );
    const session = await agent.createSession({ workspace, title: 'Max output tool' });
    const handle = session.run({ prompt: 'read the file' });
    const events = [];
    for await (const event of handle) events.push(event);

    await expect(handle.result()).resolves.toMatchObject({
      status: 'failed',
      errorCode: 'MAR_AGENT_MODEL_OUTPUT_INCOMPLETE'
    });
    expect(events.some((event) => event.type === 'tool.started')).toBe(false);
    expect(adapter.requests).toHaveLength(1);
    await agent.dispose();
  });
  it('runs a complete tool call at the output limit and sends its result in the next round', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-max-output-tool-round-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await import('node:fs/promises').then(({ mkdir }) => mkdir(workspace));
    const adapter = new CompleteToolMaxOutputAdapter();
    const agent = await createMarAgent(
      {
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: home, workspace }),
        models: [model]
      },
      () => adapter
    );
    const session = await agent.createSession({ workspace, title: 'Max output tool round' });

    await expect(session.run({ prompt: 'finish the task' }).result()).resolves.toMatchObject({
      status: 'completed',
      finalAnswer: 'completed after tool round'
    });
    expect(adapter.requests).toHaveLength(2);
    expect(adapter.requests[1]?.messages.at(-1)).toMatchObject({
      role: 'tool',
      callId: 'sleep',
      isError: false
    });
    await agent.dispose();
  });
  it('does not reuse truncated text as the final answer after a complete tool batch', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-max-output-empty-tool-round-'));
    homes.push(home);
    const adapter = new CompleteToolMaxOutputAdapter(false);
    const agent = await createMarAgent(
      {
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: home, workspace: home }),
        models: [model]
      },
      () => adapter
    );
    const session = await agent.createSession({
      workspace: home,
      title: 'Max output empty tool round'
    });
    try {
      await expect(session.run({ prompt: 'finish the task' }).result()).resolves.toMatchObject({
        status: 'failed',
        finalAnswer: '',
        errorCode: 'MAR_AGENT_MODEL_OUTPUT_INCOMPLETE'
      });
      expect(adapter.requests[1]?.messages.at(-1)).toMatchObject({
        role: 'tool',
        callId: 'sleep',
        isError: false
      });
    } finally {
      await agent.dispose();
    }
  });
  it('fails a low-token Anthropic Messages response without a follow-up request', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-anthropic-max-output-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await import('node:fs/promises').then(({ mkdir }) => mkdir(workspace));
    const requestBodies: Array<Record<string, unknown>> = [];
    const server = createServer((request, response) => {
      let body = '';
      request.setEncoding('utf8');
      request.on('data', (chunk) => (body += chunk));
      request.on('end', () => {
        requestBodies.push(JSON.parse(body) as Record<string, unknown>);
        const events = [
          { type: 'message_start', message: { id: 'anthropic-partial', usage: {} } },
          { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
          {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text: 'partial response' }
          },
          { type: 'content_block_stop', index: 0 },
          {
            type: 'message_delta',
            delta: { stop_reason: 'max_tokens' },
            usage: { output_tokens: 8 }
          },
          { type: 'message_stop' }
        ];
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.end(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''));
      });
    });
    modelServers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('server unavailable');
    const lowOutputModel = {
      ...model,
      baseUrl: `http://127.0.0.1:${address.port}`,
      maxOutputTokens: 8
    };
    const agent = await createMarAgent(
      {
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: home, workspace }),
        models: [lowOutputModel]
      },
      (configuration) => new AnthropicMessagesAdapter(configuration)
    );
    const session = await agent.createSession({ workspace, title: 'Anthropic max output' });

    await expect(session.run({ prompt: 'answer fully' }).result()).resolves.toMatchObject({
      status: 'failed',
      errorCode: 'MAR_AGENT_MODEL_OUTPUT_INCOMPLETE'
    });
    expect(requestBodies).toHaveLength(1);
    expect(requestBodies[0]?.max_tokens).toBe(8);
    await agent.dispose();
    const persisted = await readFile(
      join(await activeSessionDirectory(home, session.id), 'events-000001.jsonl'),
      'utf8'
    );
    expect(persisted.match(/"type":"turn\.user"/gu)).toHaveLength(1);
  });
  it('compacts and retries when switching to a model with a smaller context window', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-model-switch-overflow-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await import('node:fs/promises').then(({ mkdir }) => mkdir(workspace));
    const sourceModel = { ...model, id: 'large', modelId: 'large' };
    const targetModel = {
      ...model,
      id: 'small',
      modelId: 'small',
      contextWindowTokens: 30_000
    };
    const sourceAdapter = new PersistedUsageAdapter(sourceModel, 180_000);
    const targetAdapter = new ModelSwitchOverflowAdapter(targetModel);
    const agent = await createMarAgent(
      {
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: home, workspace }),
        models: [sourceModel, targetModel]
      },
      (configuration) => (configuration.id === sourceModel.id ? sourceAdapter : targetAdapter)
    );
    const session = await agent.createSession({ workspace, title: 'Model switch overflow' });
    await session.run({ prompt: 'seed history', modelId: sourceModel.id }).result();
    expect(
      await session.run({ prompt: 'continue', modelId: targetModel.id }).result()
    ).toMatchObject({ status: 'completed', finalAnswer: 'continued on switched model' });
    expect(targetAdapter.requests.filter((request) => request.toolChoice === 'none')).toHaveLength(
      1
    );
    expect(targetAdapter.requests.filter((request) => request.toolChoice !== 'none')).toHaveLength(
      2
    );
    const records = await import('../../src/session/store/index.js').then(
      async ({ JsonlSessionStore }) => {
        const store = await JsonlSessionStore.open(home);
        const value = await store.read(session.id);
        await store.close();
        return value;
      }
    );
    expect(records).toContainEqual(
      expect.objectContaining({
        type: 'compact.completed',
        payload: expect.objectContaining({
          summary: 'switched model summary',
          automatic: true,
          modelId: targetModel.id
        })
      })
    );
    await agent.dispose();
  });
  it('manually compacts oversized history without persisting a control prompt as a user turn', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-manual-compact-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await import('node:fs/promises').then(({ mkdir }) => mkdir(workspace));
    const compactModel = {
      ...model,
      contextWindowTokens: 10_000,
      maxOutputTokens: 1_000
    };
    const adapter = new CompactAdapter(compactModel, 40_000);
    const agent = await createMarAgent(
      {
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: home, workspace }),
        models: [compactModel]
      },
      () => adapter
    );
    const session = await agent.createSession({ workspace, title: 'Cancellation' });
    expect((await session.run({ prompt: 'durable objective' }).result()).status).toBe('completed');
    expect(
      (await session.compact({ prompt: 'preserve exact file and test state' }).result()).status
    ).toBe('completed');
    const compactRequest = adapter.requests.at(-1)!;
    expect(compactRequest.system).not.toContain('Textual Continuation IR');
    expect(compactRequest.messages.at(-1)?.content).toContain(
      'Write a complete, self-contained handoff'
    );
    expect(compactRequest.tools.map((tool) => tool.name)).toContain('read');
    expect(compactRequest.toolChoice).toBe('none');
    expect(compactRequest.messages[0]?.content).toContain('durable objective');
    expect(compactRequest.messages[0]?.content).toContain('preserve exact file and test state');
    expect(
      countModelTokens(
        `${compactRequest.system}${JSON.stringify(compactRequest.messages)}${JSON.stringify(compactRequest.tools)}`
      )
    ).toBeLessThanOrEqual(compactModel.contextWindowTokens);
    const records = await import('../../src/session/store/index.js').then(
      async ({ JsonlSessionStore }) => {
        const store = await JsonlSessionStore.open(home);
        const value = await store.read(session.id);
        await store.close();
        return value;
      }
    );
    expect(records.filter((record) => record.type === 'turn.user')).toHaveLength(1);
    await agent.dispose();
  });
  it('retries manual native compaction with bounded text evidence on provider overflow', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-manual-compact-fallback-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await mkdir(workspace);
    const compactModel = { ...model, contextWindowTokens: 30_000 };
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
    await session.run({ prompt: 'durable objective' }).result();
    expect(await session.compact({ prompt: 'preserve exact state' }).result()).toMatchObject({
      status: 'completed'
    });
    const compactRequests = adapter.requests.filter((request) => request.toolChoice === 'none');
    expect(compactRequests).toHaveLength(2);
    expect(compactRequests[0]?.messages.length).toBeGreaterThan(2);
    expect(baseMessages(compactRequests[1]!)).toHaveLength(2);
    expect(compactRequests[1]?.messages[0]?.content).toContain('preserve exact state');
    await agent.dispose();
  });
  it('uses authoritative Provider usage for manual native compaction when the local estimate overflows', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-manual-compact-provider-fit-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await mkdir(workspace);
    const compactModel = { ...model, contextWindowTokens: 10_000, maxOutputTokens: 1_000 };
    const adapter = new CalibratedNativeCompactAdapter(compactModel, false);
    const agent = await createMarAgent(
      {
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: home, workspace }),
        models: [compactModel]
      },
      () => adapter
    );
    const session = await agent.createSession({ workspace });
    await session.run({ prompt: 'durable objective' }).result();
    expect(await session.compact({ prompt: 'preserve exact state' }).result()).toMatchObject({
      status: 'completed'
    });
    const compactRequest = adapter.requests.find((request) => request.toolChoice === 'none');
    expect(compactRequest?.messages.length).toBeGreaterThan(2);
    expect(JSON.stringify(compactRequest)).toContain('🌐tool-evidence');
    await agent.dispose();
  });
  it('rejects persisted usage calibration when a tool result has no paired tool call', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-manual-compact-orphan-tool-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await mkdir(workspace);
    const compactModel = { ...model, contextWindowTokens: 10_000, maxOutputTokens: 1_000 };
    const seedAdapter = new CalibratedNativeCompactAdapter(compactModel, false);
    const seedAgent = await createMarAgent(
      {
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: home, workspace }),
        models: [compactModel]
      },
      () => seedAdapter
    );
    const session = await seedAgent.createSession({ workspace, title: 'Orphan tool calibration' });
    await session.run({ prompt: 'durable objective' }).result();
    await seedAgent.dispose();

    const store = await JsonlSessionStore.open(home);
    await store.append(session.id, {
      type: 'model.context',
      payload: { role: 'tool', callId: 'orphan-tool', content: 'unpaired result' }
    });
    await store.close();

    const compactAdapter = new CalibratedNativeCompactAdapter(compactModel, false);
    const compactAgent = await createMarAgent(
      {
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: home, workspace }),
        models: [compactModel]
      },
      () => compactAdapter
    );
    const reopened = await compactAgent.openSession(session.id);
    expect(await reopened.compact({ prompt: 'preserve exact state' }).result()).toMatchObject({
      status: 'completed'
    });
    const compactRequest = compactAdapter.requests.find(
      (request) => request.toolChoice === 'none'
    )!;
    expect(baseMessages(compactRequest)).toHaveLength(2);
    expect(compactRequest.messages[0]?.content).toContain('Compaction focus');
    await compactAgent.dispose();
  });
  it('restores persisted usage calibration for a paired tool result', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-manual-compact-paired-tool-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await mkdir(workspace);
    const compactModel = { ...model, contextWindowTokens: 10_000, maxOutputTokens: 1_000 };
    const seedAdapter = new CalibratedNativeCompactAdapter(compactModel, false);
    const seedAgent = await createMarAgent(
      {
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: home, workspace }),
        models: [compactModel]
      },
      () => seedAdapter
    );
    const session = await seedAgent.createSession({ workspace, title: 'Paired tool calibration' });
    await session.run({ prompt: 'durable objective' }).result();
    await seedAgent.dispose();

    const store = await JsonlSessionStore.open(home);
    await store.append(session.id, {
      type: 'model.context',
      payload: {
        role: 'tool_call',
        callId: 'paired-tool',
        name: 'read',
        arguments: { reads: [{ path: 'small.txt' }] }
      }
    });
    await store.append(session.id, {
      type: 'usage.updated',
      payload: {
        type: 'usage.updated',
        inputTokens: 7_000,
        contextInputTokens: 7_000,
        outputTokens: 500
      }
    });
    await store.append(session.id, {
      type: 'model.context',
      payload: { role: 'tool', callId: 'paired-tool', content: 'paired result' }
    });
    await store.close();

    const compactAdapter = new CalibratedNativeCompactAdapter(compactModel, false);
    const compactAgent = await createMarAgent(
      {
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: home, workspace }),
        models: [compactModel]
      },
      () => compactAdapter
    );
    const reopened = await compactAgent.openSession(session.id);
    expect(await reopened.compact({ prompt: 'preserve exact state' }).result()).toMatchObject({
      status: 'completed'
    });
    const compactRequest = compactAdapter.requests.find(
      (request) => request.toolChoice === 'none'
    )!;
    expect(compactRequest.messages.length).toBeGreaterThan(2);
    expect(JSON.stringify(compactRequest.messages)).toContain('paired result');
    await compactAgent.dispose();
  });
  it('falls back locally when authoritative Provider usage omits output tokens', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-compact-missing-output-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await mkdir(workspace);
    const compactModel = { ...model, contextWindowTokens: 10_000, maxOutputTokens: 1_000 };
    const adapter = new CalibratedNativeCompactAdapter(compactModel, false, false);
    const agent = await createMarAgent(
      {
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: home, workspace }),
        models: [compactModel]
      },
      () => adapter
    );
    const session = await agent.createSession({ workspace });
    await session.run({ prompt: 'durable objective' }).result();
    await session.compact().result();
    const compactRequest = adapter.requests.find((request) => request.toolChoice === 'none')!;
    expect(baseMessages(compactRequest)).toHaveLength(2);
    expect(JSON.stringify(compactRequest.messages)).not.toContain('<mar_environment>');
    await agent.dispose();
  });
  it('does not reuse restored Provider usage across a newer execution without usage', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-compact-stale-usage-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await mkdir(workspace);
    const compactModel = { ...model, contextWindowTokens: 10_000, maxOutputTokens: 1_000 };
    const adapter = new StaleUsageCompactAdapter(compactModel);
    const agent = await createMarAgent(
      {
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: home, workspace }),
        models: [compactModel]
      },
      () => adapter
    );
    const session = await agent.createSession({ workspace });
    await session.run({ prompt: 'first' }).result();
    await session.run({ prompt: 'second' }).result();
    const beforeManual = adapter.requests.length;
    expect((await session.compact().result()).status).toBe('completed');
    const compactRequest = adapter.requests
      .slice(beforeManual)
      .find((request) => request.toolChoice === 'none')!;
    expect(baseMessages(compactRequest)).toHaveLength(2);
    expect(JSON.stringify(compactRequest.messages)).not.toContain('<mar_environment>');
    await agent.dispose();
  });
  it('uses a text-only model to compact image history without loading or sending images', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-manual-image-compact-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await mkdir(workspace);
    const imageBase64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const visionModel: AgentModelConfiguration = {
      ...model,
      id: 'vision-compact',
      modelId: 'vision-compact',
      inputCapabilities: ['TEXT', 'IMAGE']
    };
    const textCompactModel: AgentModelConfiguration = {
      ...model,
      id: 'text-compact',
      modelId: 'text-compact',
      contextWindowTokens: 10_000,
      maxOutputTokens: 1_000
    };
    const visionRequests: ModelRequest[] = [];
    const compactRequests: ModelRequest[] = [];
    const agent = await createMarAgent(
      {
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: home, workspace }),
        models: [visionModel, textCompactModel],
        defaultModelId: visionModel.id,
        extensions: [
          {
            id: 'compact-media-hook',
            apiVersion: '1.0',
            attachSession(context) {
              context.hooks.intercept('model.request', (request, _call, next) =>
                next(
                  request.modelId === textCompactModel.id
                    ? {
                        ...request,
                        images: [{ mimeType: 'image/png', dataBase64: imageBase64 }]
                      }
                    : request
                )
              );
            }
          }
        ]
      },
      (configuration) => ({
        configuration,
        async *start(request) {
          if (configuration.id === visionModel.id) {
            visionRequests.push(request);
            yield { type: 'text.completed', itemId: 'vision', text: 'image described' };
          } else {
            compactRequests.push(request);
            yield { type: 'text.completed', itemId: 'summary', text: 'image-free handoff' };
          }
          yield { type: 'completed', reason: 'completed' };
        }
      })
    );
    const session = await agent.createSession({ workspace, title: 'Manual image compact' });
    await expect(
      session
        .run({
          prompt: 'Describe the historical image.',
          images: [{ name: 'historical.png', mimeType: 'image/png', dataBase64: imageBase64 }]
        })
        .result()
    ).resolves.toMatchObject({ status: 'completed', finalAnswer: 'image described' });
    await rm(join(await activeSessionDirectory(home, session.id), 'resources'), {
      recursive: true,
      force: true
    });

    await expect(
      session
        .compact({
          prompt: 'Preserve the textual conclusion only.',
          modelId: textCompactModel.id,
          images: [{ name: 'current.png', mimeType: 'image/png', dataBase64: imageBase64 }]
        })
        .result()
    ).resolves.toMatchObject({ status: 'completed' });

    expect(visionRequests).toHaveLength(1);
    expect(compactRequests).toHaveLength(1);
    expect(compactRequests[0]?.images).toBeUndefined();
    expect(compactRequests[0]?.messages.every((message) => message.images === undefined)).toBe(
      true
    );
    expect(
      compactRequests[0]?.messages.some((message) =>
        message.content.includes('Describe the historical image.')
      )
    ).toBe(true);
    expect(compactRequests[0]?.messages.at(-1)?.content).toContain(
      'Preserve the textual conclusion only.'
    );
    await agent.dispose();
  });
  it('lists eligible models with agent_list and honors a subagent modelId selection', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-subagent-model-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await import('node:fs/promises').then(({ mkdir }) => mkdir(workspace));
    await writeFile(join(workspace, 'input.txt'), 'subagent content\n');
    const defaultRequests: ModelRequest[] = [];
    const reviewRequests: ModelRequest[] = [];
    let requestedReasoningEffort: string | undefined = 'low';
    const reviewModel: AgentModelConfiguration = {
      ...model,
      id: 'review',
      name: 'Review Mini',
      modelId: 'review',
      conversationModel: true,
      subagentModel: true,
      reasoningEfforts: ['low', 'high'],
      defaultReasoningEffort: 'low'
    };
    const agent: Agent = await createMarAgent(
      {
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: home, workspace }),
        models: [{ ...model, conversationModel: true, subagentModel: true }, reviewModel],
        extensions: [createSubagentExtension({ agent: () => agent })]
      },
      (configuration) =>
        new SubagentModelAdapter(
          configuration.id === 'review' ? reviewRequests : defaultRequests,
          configuration.id === 'review' ? undefined : () => requestedReasoningEffort
        )
    );
    const session = await agent.createSession({ workspace, title: 'Subagent model' });
    const handle = session.run({
      prompt: 'delegate',
      reasoningEffort: 'high'
    });
    for await (const event of handle) void event;
    expect(await handle.result()).toMatchObject({
      status: 'completed',
      finalAnswer: 'parent done'
    });

    const parentPrompt = defaultRequests[0]?.system ?? '';
    expect(parentPrompt).not.toContain('# Current Agent Model');
    expect(parentPrompt).not.toContain('# Subagent Models');
    expect(parentPrompt).not.toContain('https://example.test');
    expect(parentPrompt).not.toContain('apiKey');
    const profile = JSON.parse(
      defaultRequests[1]?.messages.findLast(
        (message) => message.role === 'tool' && message.name === 'agent_list'
      )?.content ?? '{}'
    );
    expect(profile.models).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'coding' }),
        expect.objectContaining({ id: 'review' })
      ])
    );
    expect(JSON.stringify(profile)).not.toContain('apiKey');

    expect(reviewRequests.length).toBeGreaterThan(0);
    expect(
      reviewRequests.every((request) =>
        effectiveInstructions(request).includes('delegated subagent')
      )
    ).toBe(true);
    expect(reviewRequests.every((request) => request.reasoningEffort === 'low')).toBe(true);
    expect(reviewRequests[0]?.tools.some((tool) => tool.name === 'agent_start')).toBe(true);
    const taskResult = JSON.parse(
      defaultRequests.at(-1)?.messages.findLast((message) => message.role === 'tool')?.content ??
        '{}'
    );
    expect(taskResult).toMatchObject({
      waitOutcome: 'completion',
      agents: [{ status: 'SUCCEEDED', summary: 'child done' }]
    });

    requestedReasoningEffort = undefined;
    const inheritedSupportedRequestCount = reviewRequests.length;
    const inheritedSupportedSession = await agent.createSession({
      workspace,
      title: 'Subagent inherited supported effort'
    });
    const inheritedSupportedHandle = inheritedSupportedSession.run({
      prompt: 'delegate',
      reasoningEffort: 'high'
    });
    for await (const event of inheritedSupportedHandle) void event;
    expect(await inheritedSupportedHandle.result()).toMatchObject({
      status: 'completed',
      finalAnswer: 'parent done'
    });
    const inheritedSupportedReviewRequests = reviewRequests.slice(inheritedSupportedRequestCount);
    expect(inheritedSupportedReviewRequests.length).toBeGreaterThan(0);
    expect(
      inheritedSupportedReviewRequests.every((request) => request.reasoningEffort === 'high')
    ).toBe(true);

    const inheritedUnsupportedRequestCount = reviewRequests.length;
    const unsupportedSession = await agent.createSession({
      workspace,
      title: 'Subagent unsupported effort'
    });
    const unsupportedHandle = unsupportedSession.run({
      prompt: 'delegate',
      reasoningEffort: 'xhigh'
    });
    for await (const event of unsupportedHandle) void event;
    expect(await unsupportedHandle.result()).toMatchObject({
      status: 'completed',
      finalAnswer: 'parent done'
    });
    const unsupportedReviewRequests = reviewRequests.slice(inheritedUnsupportedRequestCount);
    expect(unsupportedReviewRequests.length).toBeGreaterThan(0);
    expect(unsupportedReviewRequests.every((request) => request.reasoningEffort === 'low')).toBe(
      true
    );

    requestedReasoningEffort = 'xhigh';
    const explicitUnsupportedRequestCount = reviewRequests.length;
    const explicitUnsupportedSession = await agent.createSession({
      workspace,
      title: 'Subagent explicit unsupported effort'
    });
    const explicitUnsupportedHandle = explicitUnsupportedSession.run({
      prompt: 'delegate',
      reasoningEffort: 'high'
    });
    for await (const event of explicitUnsupportedHandle) void event;
    expect(await explicitUnsupportedHandle.result()).toMatchObject({
      status: 'completed',
      finalAnswer: 'parent done'
    });
    expect(reviewRequests).toHaveLength(explicitUnsupportedRequestCount);
    const explicitUnsupportedTaskResult = JSON.parse(
      defaultRequests.at(-1)?.messages.findLast((message) => message.role === 'tool')?.content ??
        '{}'
    );
    expect(explicitUnsupportedTaskResult).toMatchObject({
      error: 'MAR_AGENT_SUBAGENT_REASONING_EFFORT_UNAVAILABLE',
      message: 'The selected child effort is unavailable.'
    });
    await agent.dispose();
  });
});
