import { expect, it, vi } from 'vitest';
import { NodeRequestError } from '../../src/node-request-error.js';
import { personalAgentQuestions } from '../../src/personal-agent-questions.js';

const source = {
  action: 'questions' as const,
  nodeId: 'node',
  workspaceId: 'workspace',
  sessionId: 'session'
};
const question = {
  id: 'platform',
  prompt: 'Choose a platform',
  input: 'SINGLE_SELECT' as const,
  options: [{ value: 'linux', label: 'Linux', description: null }],
  allowOther: false
};

it('reads only the scoped question projection and retains notification item IDs', async () => {
  const call = vi.fn(async () => ({
    view: 'questions',
    workspaceId: 'workspace',
    sessionId: 'session',
    runId: 'run',
    requests: [
      { requestId: 'request', itemId: 'native:item', questions: [question], private: true },
      { requestId: 'other-request', itemId: 'native:other-item', questions: [question] }
    ],
    private: true
  }));

  expect(await personalAgentQuestions(source, call)).toEqual({
    view: 'questions',
    workspaceId: 'workspace',
    sessionId: 'session',
    runId: 'run',
    requests: [
      { requestId: 'request', itemId: 'native:item', questions: [question] },
      { requestId: 'other-request', itemId: 'native:other-item', questions: [question] }
    ]
  });
  expect(call).toHaveBeenCalledWith('session.get', {
    workspaceId: 'workspace',
    sessionId: 'session',
    view: 'questions'
  });
});

it('rejects a missing or mismatched projection instead of treating it as no questions', async () => {
  for (const result of [
    { view: 'marctl', workspaceId: 'workspace', sessionId: 'session', session: {} },
    { view: 'questions', workspaceId: 'other', sessionId: 'session', runId: null, requests: [] },
    { view: 'questions', workspaceId: 'workspace', sessionId: 'other', runId: null, requests: [] },
    {
      view: 'questions',
      workspaceId: 'workspace',
      sessionId: 'session',
      runId: null,
      requests: [{ requestId: 'request', itemId: 'item', questions: [question] }]
    },
    {
      view: 'questions',
      workspaceId: 'workspace',
      sessionId: 'session',
      runId: 'run',
      requests: [
        { requestId: 'request', itemId: 'item', questions: [{ ...question, input: 'OTHER' }] }
      ]
    }
  ]) {
    await expect(personalAgentQuestions(source, async () => result)).rejects.toThrow(
      'NODE_RESPONSE_INVALID'
    );
  }
});

it('preserves an explicit empty query result and returns current requests independently of older items', async () => {
  const empty = {
    view: 'questions',
    workspaceId: 'workspace',
    sessionId: 'session',
    runId: null,
    requests: []
  };
  expect(await personalAgentQuestions(source, async () => empty)).toEqual(empty);
  const stale = {
    ...empty,
    runId: 'current-run',
    requests: [{ requestId: 'new-question', itemId: 'current-item', questions: [question] }]
  };
  expect(await personalAgentQuestions(source, async () => stale)).toEqual(stale);
});

it('submits complete target-bound answers and requires an explicit accepted receipt', async () => {
  const answer = {
    action: 'question.answer' as const,
    nodeId: 'node',
    workspaceId: 'workspace',
    sessionId: 'session',
    runId: 'run',
    requestId: 'request',
    answers: { platform: ['linux'] }
  };
  const call = vi.fn(async () => ({ accepted: true, ignored: true }));
  expect(await personalAgentQuestions(answer, call)).toEqual({
    accepted: true
  });
  expect(call).toHaveBeenCalledWith('run.user-input.respond', {
    workspaceId: 'workspace',
    sessionId: 'session',
    runId: 'run',
    requestId: 'request',
    answers: { platform: ['linux'] }
  });
  await expect(personalAgentQuestions(answer, async () => ({ accepted: false }))).rejects.toThrow(
    'REMOTE_OPERATION_OUTCOME_UNKNOWN'
  );
  await expect(
    personalAgentQuestions(answer, async () => {
      throw new NodeRequestError(
        { error: 'NODE_REQUEST_FAILED', message: 'request failed' },
        'request-id'
      );
    })
  ).rejects.toMatchObject({ code: 'REMOTE_OPERATION_OUTCOME_UNKNOWN' });
});
