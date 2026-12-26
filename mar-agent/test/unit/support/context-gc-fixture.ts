import { formatReadContextItem } from '../../../src/prompts/read-context.js';
import type { ModelMessage, ModelUsage } from '../../../src/model/contracts.js';
import { planContextGc } from '../../../src/runtime/context/gc.js';
import { buildContextProjection } from '../../../src/runtime/context/projection.js';
import type { SessionRecord } from '../../../src/session/store/index.js';

export function records() {
  let sequence = 0;
  const values: SessionRecord[] = [];
  const add = (
    type: string,
    payload: unknown,
    input: { executionId?: string; turnId?: string } = {}
  ) => {
    // Tool lifecycle events carry the same Execution identity as modelContext.
    const executionId = input.executionId ?? (type.startsWith('tool.') ? 'execution' : undefined);
    const turnId = input.turnId ?? (type.startsWith('tool.') ? 'turn' : undefined);
    const record: SessionRecord = {
      recordId: `record-${++sequence}`,
      sequence,
      timestamp: new Date(1_800_000_000_000 + sequence).toISOString(),
      sessionId: 'session',
      ...(executionId === undefined ? {} : { executionId }),
      ...(turnId === undefined ? {} : { turnId }),
      type,
      payload
    };
    values.push(record);
    return record;
  };
  add('session.created', { title: 'GC', workspace: '/workspace' });
  return { values, add };
}

export function modelContext(
  add: ReturnType<typeof records>['add'],
  message: ModelMessage
): SessionRecord {
  return add('model.context', message, { executionId: 'execution', turnId: 'turn' });
}

export function successfulRollout(
  add: ReturnType<typeof records>['add'],
  usage: ModelUsage = {
    inputTokens: 6_000,
    contextInputTokens: 6_000,
    cacheReadTokens: 0,
    cacheWriteTokens: 0
  }
) {
  add(
    'model.attempt',
    {
      purpose: 'EXECUTION',
      protocol: 'OPENAI_RESPONSES',
      transport: 'HTTP',
      state: 'STARTED',
      attempt: 1,
      maxAttempts: 5,
      continuation: false,
      credentialReason: 'REQUEST'
    },
    { executionId: 'execution' }
  );
  add(
    'model.context',
    {
      role: 'provider',
      content: '',
      provider: 'OPENAI_RESPONSES',
      providerModelId: 'coding',
      item: {
        type: 'reasoning',
        id: 'complete-native-item',
        encrypted_content: 'opaque',
        summary: []
      }
    },
    { executionId: 'execution' }
  );
  add('usage.updated', { type: 'usage.updated', ...usage });
  return add(
    'model.attempt',
    {
      purpose: 'EXECUTION',
      protocol: 'OPENAI_RESPONSES',
      transport: 'HTTP',
      state: 'SUCCEEDED',
      attempt: 1,
      maxAttempts: 5,
      continuation: false,
      credentialReason: 'REQUEST'
    },
    { executionId: 'execution' }
  );
}

export function successfulRolloutWithoutUsage(add: ReturnType<typeof records>['add']) {
  add(
    'model.attempt',
    {
      purpose: 'EXECUTION',
      protocol: 'OPENAI_RESPONSES',
      transport: 'HTTP',
      state: 'STARTED',
      attempt: 1,
      maxAttempts: 5,
      continuation: false,
      credentialReason: 'REQUEST'
    },
    { executionId: 'execution' }
  );
  add(
    'model.context',
    {
      role: 'provider',
      content: '',
      provider: 'OPENAI_RESPONSES',
      providerModelId: 'coding',
      item: {
        type: 'reasoning',
        id: 'complete-native-item',
        encrypted_content: 'opaque',
        summary: []
      }
    },
    { executionId: 'execution' }
  );
  return add(
    'model.attempt',
    {
      purpose: 'EXECUTION',
      protocol: 'OPENAI_RESPONSES',
      transport: 'HTTP',
      state: 'SUCCEEDED',
      attempt: 1,
      maxAttempts: 5,
      continuation: false,
      credentialReason: 'REQUEST'
    },
    { executionId: 'execution' }
  );
}

export function requestProjection(values: readonly SessionRecord[]) {
  const projection = buildContextProjection(values);
  return {
    messages: projection.entries.flatMap((entry) =>
      entry.message === undefined ? [] : [entry.message]
    ),
    messageSources: projection.entries.flatMap((entry) =>
      entry.message === undefined ? [] : [entry.record]
    )
  };
}

export function plan(
  values: readonly SessionRecord[],
  usage: ModelUsage = {
    inputTokens: 6_000,
    contextInputTokens: 6_000,
    cacheReadTokens: 0,
    cacheWriteTokens: 0
  },
  activeProcessIds: ReadonlySet<string> = new Set()
) {
  return planContextGc({
    records: values,
    ...requestProjection(values),
    system: 'System.',
    tools: [],
    modelId: 'coding',
    contextWindowTokens: 10_000,
    usage,
    workspace: '/workspace',
    platform: 'linux',
    activeProcessIds
  });
}

export function readOutput(path: string, body: string, index = 0): string {
  return formatReadContextItem(
    index,
    {
      path,
      encoding: 'utf-8',
      newline: 'lf',
      startLine: 1,
      endLine: 2,
      eof: true,
      truncated: false
    },
    body
  );
}

export function addSuccessfulPatchScenario(
  fixture: ReturnType<typeof records>,
  input: { path?: string; body?: string; providerAlias?: boolean } = {}
) {
  const path = input.path ?? 'src/a.ts';
  const readCall = modelContext(fixture.add, {
    role: 'tool_call',
    content: '',
    callId: 'read-1',
    name: 'read',
    arguments: { reads: [{ path }] }
  });
  const readResult = modelContext(fixture.add, {
    role: 'tool',
    callId: 'read-1',
    content: readOutput(path, input.body ?? `1\t${'alpha '.repeat(2_000)}`)
  });
  const patchText = [
    '*** Begin Patch',
    `*** Update File: ${path}`,
    '@@',
    '-alpha',
    '+beta',
    '*** End Patch'
  ].join('\n');
  const providerAlias = input.providerAlias
    ? modelContext(fixture.add, {
        role: 'provider',
        content: '',
        provider: 'OPENAI_RESPONSES',
        providerModelId: 'coding',
        item: {
          type: 'custom_tool_call',
          call_id: 'patch-1',
          name: 'apply_patch',
          input: patchText
        }
      })
    : undefined;
  const patchCall = modelContext(fixture.add, {
    role: 'tool_call',
    content: '',
    callId: 'patch-1',
    name: 'apply_patch',
    arguments: patchText,
    inputMode: 'freeform'
  });
  fixture.add('tool.completed', {
    type: 'tool.completed',
    toolName: 'apply_patch',
    callId: 'patch-1',
    summary: 'applied',
    data: {
      files: [
        {
          path,
          operation: 'modified',
          addedLines: 1,
          deletedLines: 1
        }
      ],
      totals: { files: 1, addedLines: 1, deletedLines: 1 }
    }
  });
  const patchResult = modelContext(fixture.add, {
    role: 'tool',
    callId: 'patch-1',
    content: JSON.stringify({
      files: [
        {
          path,
          operation: 'modified',
          addedLines: 1,
          deletedLines: 1
        }
      ],
      totals: { files: 1, addedLines: 1, deletedLines: 1 }
    })
  });
  return { readCall, readResult, providerAlias, patchCall, patchResult };
}
