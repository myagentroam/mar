import type { ModelMessage } from '../../../src/model/contracts.js';
import type { SessionRecord } from '../../../src/session/store/index.js';
import { planContextGc } from '../../../src/runtime/context/gc.js';
import { buildContextProjection } from '../../../src/runtime/context/projection.js';

export function records() {
  const values: SessionRecord[] = [];
  let sequence = 0;
  const add = (type: string, payload: unknown, executionId = 'execution') => {
    const record: SessionRecord = {
      recordId: `record-${++sequence}`,
      sequence,
      timestamp: new Date().toISOString(),
      sessionId: 'session',
      executionId,
      turnId: 'turn',
      type,
      payload
    };
    values.push(record);
    return record;
  };
  add('session.created', { title: 'observations', workspace: '/workspace' });
  add('execution.header', { modelId: 'coding', contextWindowTokens: 10000 });
  return { values, add };
}

export function modelContext(add: ReturnType<typeof records>['add'], message: ModelMessage) {
  return add('model.context', message);
}

export function successfulRollout(add: ReturnType<typeof records>['add']) {
  add('model.attempt', { purpose: 'EXECUTION', state: 'STARTED' });
  add('model.context', {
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
  });
  add('usage.updated', {
    type: 'usage.updated',
    inputTokens: 6000,
    contextInputTokens: 6000,
    cacheReadTokens: 0,
    cacheWriteTokens: 0
  });
  add('model.attempt', { purpose: 'EXECUTION', state: 'SUCCEEDED' });
}

export function requestProjection(values: readonly SessionRecord[]) {
  const projection = buildContextProjection(values);
  return {
    messages: projection.entries.flatMap((e) => (e.message ? [e.message] : [])),
    messageSources: projection.entries.flatMap((e) => (e.message ? [e.record] : []))
  };
}

export function plan(values: readonly SessionRecord[], modelProtocol?: string) {
  return planContextGc({
    records: values,
    ...requestProjection(values),
    system: 'System.',
    tools: [],
    modelId: 'coding',
    ...(modelProtocol === undefined ? {} : { modelProtocol }),
    contextWindowTokens: 10000,
    usage: { inputTokens: 6000, contextInputTokens: 6000, cacheReadTokens: 0, cacheWriteTokens: 0 },
    workspace: '/workspace',
    platform: 'linux',
    activeProcessIds: new Set()
  });
}
