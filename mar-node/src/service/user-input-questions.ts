import type { NodeRuntimeState } from '../runtime-state.js';
import { assertRunOwner } from './run-ownership-policy.js';
import { runConversationItemId } from '../session/runtime/conversation-projection.js';
import { isPlainRecord } from '../util/records.js';

export interface PublicUserInputQuestion {
  readonly id: string;
  readonly prompt: string;
  readonly input: 'SINGLE_SELECT' | 'MULTI_SELECT' | 'SHORT_TEXT';
  readonly options: readonly {
    readonly value: string;
    readonly label: string;
    readonly description: string | null;
  }[];
  readonly allowOther: boolean;
  readonly multiSelect?: boolean;
}

export interface PublicUserInputRequest {
  readonly requestId: string;
  readonly itemId: string;
  readonly questions: readonly PublicUserInputQuestion[];
}

/** A scoped read and its later reply must resolve the same public Run, never an Execution alias. */
export function liveUserInput(
  runtime: NodeRuntimeState,
  workspaceId: string,
  sessionId: string,
  userId: unknown,
  expectedRunId?: string
) {
  if (!Number.isSafeInteger(userId)) throw new Error('RESOURCE_ACCESS_DENIED');
  const run = runtime.activeSessionRun(sessionId);
  if (!run || run.status !== 'RUNNING') return;
  if (
    run.sessionId !== sessionId ||
    run.workspaceId !== workspaceId ||
    (expectedRunId !== undefined && run.id !== expectedRunId)
  )
    throw new Error('USER_INPUT_NOT_FOUND');
  assertRunOwner(run, userId);
  const executionId = runtime.currentExecutionId(run.id);
  const execution = executionId === undefined ? undefined : runtime.executionSnapshot(executionId);
  if (!execution || execution.status !== 'RUNNING') return { runId: run.id, requests: [] };
  if (execution.runId !== run.id || execution.sessionId !== sessionId)
    throw new Error('USER_INPUT_NOT_FOUND');
  const turn = runtime.conversationTurnForExecution(execution.executionId);
  return {
    runId: run.id,
    executionId: execution.executionId,
    requests: projectPendingUserInputRequests(run.id, turn?.items ?? [])
  };
}

/** Projects complete, live Runner-normalized questions without exposing native payloads. */
function projectPendingUserInputRequests(
  runId: string,
  items: readonly {
    readonly id: string;
    readonly kind: string;
    readonly status: string;
    readonly payload: unknown;
  }[]
): PublicUserInputRequest[] {
  // Runtime keys are Run-scoped; notifications carry the original item ID separately.
  const prefix = runConversationItemId(runId, '');
  const requests = items.flatMap((item) => {
    if (item.kind !== 'user_input_request' || item.status !== 'PENDING') return [];
    if (!isPlainRecord(item.payload)) throw new Error('USER_INPUT_INVALID');
    const { requestId, questions } = item.payload;
    if (
      typeof requestId !== 'string' ||
      requestId.length === 0 ||
      requestId.length > 128 ||
      !Array.isArray(questions) ||
      questions.length === 0
    )
      throw new Error('USER_INPUT_INVALID');
    const projected = questions.map(projectQuestion);
    if (projected.some((question) => question === undefined)) throw new Error('USER_INPUT_INVALID');
    const validQuestions = projected as PublicUserInputQuestion[];
    const questionIds = new Set(validQuestions.map(({ id }) => id));
    if (
      questionIds.size !== validQuestions.length ||
      !item.id.startsWith(prefix) ||
      item.id.length === prefix.length ||
      item.id.length > 128
    )
      throw new Error('USER_INPUT_INVALID');
    return [{ requestId, itemId: item.id.slice(prefix.length), questions: validQuestions }];
  });
  const requestIds = new Set<string>();
  const itemIds = new Set<string>();
  for (const request of requests) {
    if (requestIds.has(request.requestId) || itemIds.has(request.itemId))
      throw new Error('USER_INPUT_INVALID');
    requestIds.add(request.requestId);
    itemIds.add(request.itemId);
  }
  return requests;
}

/** Validate the exact answer set before any Runner callback can consume its request. */
export function validateUserInputAnswers(
  questions: readonly PublicUserInputQuestion[],
  answers: unknown
): asserts answers is Record<string, unknown[]> {
  if (!isPlainRecord(answers)) throw new Error('USER_INPUT_INVALID');
  const ids = new Set(questions.map(({ id }) => id));
  const answerIds = Object.keys(answers);
  if (
    ids.size !== questions.length ||
    answerIds.length !== ids.size ||
    answerIds.some((id) => !ids.has(id))
  )
    throw new Error('USER_INPUT_INVALID');

  for (const question of questions) {
    const values = answers[question.id];
    if (
      !Array.isArray(values) ||
      values.length === 0 ||
      values.length > 8 ||
      values.some((value) => typeof value !== 'string' || value.length === 0 || value.length > 500)
    )
      throw new Error('USER_INPUT_INVALID');
    const multiSelect = question.input === 'MULTI_SELECT' || question.multiSelect === true;
    if (!multiSelect && values.length !== 1) throw new Error('USER_INPUT_INVALID');
    if (
      !question.allowOther &&
      values.some((value) => !question.options.some((option) => option.value === value))
    )
      throw new Error('USER_INPUT_INVALID');
  }
}

function projectQuestion(value: unknown): PublicUserInputQuestion | undefined {
  if (!isPlainRecord(value)) return undefined;
  const { id, prompt, input, options, allowOther, multiSelect } = value;
  if (
    typeof id !== 'string' ||
    id.length === 0 ||
    id.length > 128 ||
    typeof prompt !== 'string' ||
    prompt.length > 5000 ||
    (input !== 'SINGLE_SELECT' && input !== 'MULTI_SELECT' && input !== 'SHORT_TEXT') ||
    !Array.isArray(options) ||
    typeof allowOther !== 'boolean' ||
    (multiSelect !== undefined && typeof multiSelect !== 'boolean')
  )
    return undefined;
  const projectedOptions = options.map((option) => {
    if (!isPlainRecord(option)) return undefined;
    const { value, label, description } = option;
    if (
      typeof value !== 'string' ||
      value.length > 500 ||
      typeof label !== 'string' ||
      label.length > 500 ||
      (description !== null && (typeof description !== 'string' || description.length > 1000))
    )
      return undefined;
    return { value, label, description };
  });
  if (projectedOptions.some((option) => option === undefined)) return undefined;
  return {
    id,
    prompt,
    input,
    options: projectedOptions as NonNullable<(typeof projectedOptions)[number]>[],
    allowOther,
    ...(multiSelect === undefined ? {} : { multiSelect })
  };
}
