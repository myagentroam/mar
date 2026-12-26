import { baseMessages } from './model-context.js';
import { rm } from 'node:fs/promises';
import { type Server } from 'node:http';
import { afterEach } from 'vitest';
import { SecretValue, type AgentModelConfiguration } from '../../../src/index.js';
import {
  type ModelAdapter,
  type ModelEvent,
  type ModelRequest
} from '../../../src/model/contracts.js';

export const homes: string[] = [];

export const modelServers: Server[] = [];
afterEach(async () => {
  await Promise.all(
    modelServers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        })
    )
  );
  await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
});

export const model: AgentModelConfiguration = {
  id: 'coding',
  name: 'Coding',
  protocol: 'ANTHROPIC_MESSAGES',
  baseUrl: 'https://example.test',
  apiKey: new SecretValue('secret'),
  modelId: 'coding',
  contextWindowTokens: 200_000,
  maxOutputTokens: 4096,
  inputCapabilities: ['TEXT'],
  outputCapabilities: ['TEXT'],
  reasoningEfforts: [],
  defaultReasoningEffort: 'medium',
  hostedWebSearch: false,
  responsesPreviousResponseId: false,
  enabled: true
};

export class HistoryAdapter implements ModelAdapter {
  readonly configuration = model;
  readonly requests: ModelRequest[] = [];
  async *start(request: ModelRequest): AsyncIterable<ModelEvent> {
    this.requests.push(request);
    if (this.requests.length === 3) {
      yield { type: 'text.delta', itemId: 'answer', phase: 'final_answer', delta: 'answer-' };
      yield {
        type: 'reasoning.completed',
        representation: 'summary',
        itemId: 'reasoning',
        text: 'Compaction reasoning must remain internal.'
      };
    }
    yield { type: 'text.completed', itemId: 'answer', text: `answer-${this.requests.length}` };
    yield { type: 'completed', reason: 'completed' };
  }
}

export class CalibratedNativeCompactAdapter implements ModelAdapter {
  readonly requests: ModelRequest[] = [];
  private seeded = false;
  constructor(
    readonly configuration: AgentModelConfiguration,
    private readonly automatic: boolean,
    private readonly reportOutputTokens = true
  ) {}
  async *start(request: ModelRequest): AsyncIterable<ModelEvent> {
    this.requests.push(request);
    if (request.toolChoice === 'none') {
      yield { type: 'text.completed', itemId: 'summary', text: 'calibrated native summary' };
      yield { type: 'completed', reason: 'completed' };
      return;
    }
    const latestContent = baseMessages(request).at(-1)?.content;
    const isSeedRequest = latestContent === 'seed' || latestContent === 'durable objective';
    if (isSeedRequest && !this.seeded) this.seeded = true;
    yield {
      type: 'text.completed',
      itemId: 'answer',
      text: isSeedRequest
        ? '🌐tool-evidence'.repeat(4_000)
        : this.automatic
          ? 'continued after calibrated compact'
          : 'continued'
    };
    yield {
      type: 'usage',
      usage: {
        inputTokens: this.automatic ? 18_000 : 7_000,
        contextInputTokens: this.automatic ? 18_000 : 7_000,
        ...(this.reportOutputTokens ? { outputTokens: this.automatic ? 100 : 500 } : {})
      }
    };
    yield { type: 'completed', reason: 'completed' };
  }
}

export class CompactOverflowFallbackAdapter implements ModelAdapter {
  readonly requests: ModelRequest[] = [];
  normalCalls = 0;
  constructor(readonly configuration: AgentModelConfiguration) {}
  async *start(request: ModelRequest): AsyncIterable<ModelEvent> {
    this.requests.push(request);
    if (request.toolChoice === 'none') {
      if (baseMessages(request).length > 2)
        throw new (await import('../../../src/error.js')).AgentError(
          'context_length_exceeded',
          'Native compact exceeded the provider context window.'
        );
      yield { type: 'text.completed', itemId: 'summary', text: 'fallback summary' };
      yield { type: 'completed', reason: 'completed' };
      return;
    }
    this.normalCalls++;
    yield {
      type: 'text.completed',
      itemId: 'answer',
      text: this.normalCalls === 1 ? 'seeded' : 'continued after fallback'
    };
    yield {
      type: 'usage',
      usage: {
        inputTokens: this.normalCalls === 1 ? 8_200 : 100,
        contextInputTokens: this.normalCalls === 1 ? 8_200 : 100,
        outputTokens: 20
      }
    };
    yield { type: 'completed', reason: 'completed' };
  }
}

export class PersistedUsageAdapter implements ModelAdapter {
  readonly requests: ModelRequest[] = [];
  constructor(
    readonly configuration: AgentModelConfiguration,
    public reportedContextTokens: number
  ) {}
  async *start(request: ModelRequest): AsyncIterable<ModelEvent> {
    this.requests.push(request);
    if (request.toolChoice === 'none') {
      yield { type: 'text.completed', itemId: 'summary', text: 'persisted usage summary' };
      yield { type: 'completed', reason: 'completed' };
      return;
    }
    yield { type: 'text.completed', itemId: 'answer', text: 'continued from persisted usage' };
    yield {
      type: 'usage',
      usage: {
        inputTokens: this.reportedContextTokens,
        contextInputTokens: this.reportedContextTokens,
        outputTokens: 20
      }
    };
    yield { type: 'completed', reason: 'completed' };
  }
}
