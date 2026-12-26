import { runtimeModelDefaults } from './runtime-model-defaults.js';
import { vi } from 'vitest';
import type { HostDescription, AgentHost } from '../../../../mar-agent/src/host.js';
import type { AgentEvent, AgentSession } from '../../../../mar-agent/src/index.js';
import { type MarAgentRuntimeModelConfiguration } from '../../../../packages/protocol/src/index.js';
import { type HostedLocalAgentHostInput } from '../../../src/runner/mar-agent/conversation-runtime.js';

export const model: MarAgentRuntimeModelConfiguration = {
  ...runtimeModelDefaults,
  id: 'model-1',
  name: 'Model One',
  protocol: 'OPENAI_RESPONSES',
  baseUrl: 'https://models.example.test/v1',
  credential: { type: 'INLINE_API_KEY', value: 'secret' },
  modelId: 'model-one',
  contextWindowTokens: 100_000,
  maxOutputTokens: 4096,
  inputCapabilities: ['TEXT'],
  outputCapabilities: ['TEXT'],
  reasoningEfforts: ['high'],
  defaultReasoningEffort: 'high',
  hostedWebSearch: false,
  responsesPreviousResponseId: false,
  enabled: true
};

export function agent(overrides: {
  readonly createSession?: () => Promise<AgentSession>;
  readonly openSession?: () => Promise<AgentSession>;
}) {
  return {
    createSession: vi.fn(overrides.createSession),
    openSession: vi.fn(overrides.openSession),
    listSessions: vi.fn(),
    getSession: vi.fn(async () => ({
      id: 'native-session',
      title: 'New session',
      workspace: '/workspace',
      createdAt: '2026-01-01T00:00:00.000Z',
      lastActivityAt: '2026-01-01T00:00:00.000Z',
      source: { type: 'user' as const },
      automaticTitlePending: false
    })),
    setSessionTitle: vi.fn(async () => true),
    deleteSession: vi.fn(),
    deleteSessions: vi.fn(),
    dispose: vi.fn(async () => undefined)
  };
}

export function session(
  id: string,
  handle: ReturnType<typeof execution> & { initialInputTimestamp?: string }
): AgentSession {
  return {
    id,
    subscribe: vi.fn(() => ({ unsubscribe: vi.fn() })),
    openRun: vi.fn(),
    joinExecution: () => undefined,
    run: vi.fn(() => handle),
    steer: vi.fn(async () => ({ status: 'notAccepted' as const })),
    plan: vi.fn(),
    compact: vi.fn(),
    cancel: vi.fn()
  };
}

export function execution(
  events: AgentEvent[] = [
    {
      eventId: 'event-1',
      sequence: 1,
      timestamp: '2026-08-31T00:00:00.000Z',
      sessionId: 'session-1',
      executionId: 'execution-1',
      type: 'execution.started',
      mode: 'run'
    },
    {
      eventId: 'event-2',
      sequence: 2,
      timestamp: '2026-08-31T00:00:01.000Z',
      sessionId: 'session-1',
      executionId: 'execution-1',
      type: 'execution.completed'
    }
  ],
  pause?: {
    readonly after: number;
    readonly promise: Promise<void>;
  },
  remainingEvents: AgentEvent[] = []
) {
  let completed = false;
  return {
    executionId: 'execution-1',
    initialInputCommit: async () => true,
    async *[Symbol.asyncIterator]() {
      for (const [index, event] of events.entries()) {
        yield event;
        if (pause?.after === index + 1) await pause.promise;
      }
      for (const event of remainingEvents) yield event;
      completed = true;
    },
    result: vi.fn(async () => ({
      executionId: 'execution-1',
      status: 'completed' as const,
      finalAnswer: 'Done'
    })),
    cancel: vi.fn(() => undefined),
    completed: () => completed
  };
}

export function historyEntries(index: number) {
  const userSequence = index * 2 - 1;
  const completedSequence = index * 2;
  const timestamp = `2026-09-${String(index).padStart(2, '0')}T00:00:00.000Z`;
  return [
    {
      kind: 'user' as const,
      sequence: userSequence,
      timestamp,
      sessionId: 'session-1',
      executionId: `execution-${index}`,
      turnId: `turn-${index}`,
      text: `Question ${index}`
    },
    {
      kind: 'event' as const,
      sequence: completedSequence,
      event: {
        eventId: `event-${completedSequence}`,
        sequence: completedSequence,
        timestamp,
        sessionId: 'session-1',
        executionId: `execution-${index}`,
        turnId: `turn-${index}`,
        type: 'execution.completed' as const
      }
    }
  ];
}

export function host(input: HostedLocalAgentHostInput): AgentHost {
  return {
    describe: vi.fn(async (): Promise<HostDescription> => ({
      apiVersion: '1.0',
      mode: 'node',
      homeDirectory: input.homeDirectory,
      platform: 'linux',
      architecture: 'x64',
      shell: { name: 'bash', path: '/bin/bash' },
      guaranteedCommands: {},
      capabilities: [],
      limits: { maxProcesses: 1, maxOutputBytes: 1, maxExecutionMs: 1 }
    })),
    executeTool: vi.fn(),
    emit: vi.fn(),
    dispose: vi.fn(async () => undefined)
  };
}
