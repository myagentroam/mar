import { modelFields, modelRows } from '../../util/model-fields.js';
import { AgentError } from '@myagentroam/agent';
import type { ExtensionToolSpec } from '@myagentroam/agent/extensions';
import { z } from 'zod';
import { isPlainRecord } from '../../util/records.js';
import { whiteboardOperationEvent, type WhiteboardToolResult } from './whiteboard-presentation.js';
import type { WhiteboardService } from './whiteboard-service.js';
import type { WhiteboardUpdate } from './whiteboard-store.js';

const id = z.string().min(1).max(256);
const revision = z.number().int().nonnegative();
const content = z.string().min(1).max(8192);
const operation = z.union([
  z.strictObject({ op: z.literal('add'), content }),
  z.strictObject({ op: z.literal('update'), id, expectedRevision: revision, content }),
  z.strictObject({ op: z.literal('del'), id, expectedRevision: revision }),
  z.strictObject({ op: z.literal('clear'), expectedBoardRevision: revision })
]);
const args = z.strictObject({
  action: z.enum(['read', 'join', 'leave', 'update']),
  // Responses strict mode sends null for unused optional operands.
  boardAgentId: id
    .nullish()
    .describe(
      'The Agent ID of the board owner. Required for join and update. For read, omit to read your own board.'
    ),
  ops: z
    .array(operation)
    .min(1)
    .max(128)
    .nullish()
    .describe('Required for update only. Operations run in the order listed.')
});

export type WhiteboardToolInput =
  | { readonly action: 'read'; readonly boardAgentId?: string }
  | { readonly action: 'join'; readonly boardAgentId: string }
  | { readonly action: 'leave' }
  | {
      readonly action: 'update';
      readonly boardAgentId: string;
      readonly ops: WhiteboardUpdate['ops'];
    };
export type WhiteboardInvoke = (
  executionId: string,
  input: WhiteboardToolInput
) => WhiteboardToolResult;

/** Adapt one domain operation without adding display metadata to the model receipt. */
export function invokeWhiteboard(
  board: WhiteboardService,
  runId: string,
  input: WhiteboardToolInput,
  ownerName: (boardAgentId: string) => string | undefined
): WhiteboardToolResult {
  const result = ((): WhiteboardToolResult => {
    switch (input.action) {
      case 'read':
        return { data: board.read(runId, input.boardAgentId) };
      case 'join':
        return { data: board.join(runId, input.boardAgentId) };
      case 'leave':
        return { data: board.leave(runId) };
      case 'update': {
        const { entryChanges, ...data } = board.update(runId, {
          expectedBoardId: input.boardAgentId,
          ops: input.ops
        });
        return { data, entryChanges };
      }
    }
  })();
  const id = result.data.boardAgentId;
  return id ? { ...result, boardAgentName: ownerName(id) } : result;
}

function invalidInput(): AgentError {
  return new AgentError(
    'WHITEBOARD_INPUT_INVALID',
    'Use read with an optional boardAgentId, join with boardAgentId, leave without operands, or update with boardAgentId and a non-empty ops list.'
  );
}

/** Reject extra top-level fields before the SDK can normalize them away. */
export function rejectExtraWhiteboardFields(input: unknown): void {
  if (isPlainRecord(input) && Object.keys(input).some((key) => !Object.hasOwn(args.shape, key)))
    throw invalidInput();
}

/** Model-facing contract for the one Whiteboard tool; it owns no board state. */
export function whiteboardTool(
  invoke: WhiteboardInvoke,
  resolveExecution: (sdkExecutionId: string) => string | undefined
): ExtensionToolSpec {
  return {
    name: 'whiteboard',
    allowedCallers: ['direct', 'programmatic'],
    // Joining changes which boards later calls (including sleep) use.
    parallelSafety: 'serial',
    description: [
      'Read, join, leave, or edit a whiteboard, a shared working memory for collaborating agents.',
      'Read your own board or another board in this workspace by the owner’s Agent ID, without changing your follow or write access. Returns boardAgentId, boardRevision, entries with IDs and revisions, and up to 10 recentChanges.',
      'Join an active board by the owner’s Agent ID to follow it. This replaces the one other board you follow, not your own board. Leave cancels your follow without deleting board contents or affecting your own board. Leave takes no boardAgentId or ops.',
      'Update applies add, update, del, and clear in order to your own board or a board you actively follow. Update and del require the entry revision; clear requires the board revision. If any operation fails, none are applied.'
    ].join('\n\n'),
    inputSchema: z.toJSONSchema(args, { target: 'draft-7' }),
    parseInput(input): WhiteboardToolInput {
      const parsed = args.safeParse(input);
      if (parsed.success) {
        const { action, boardAgentId, ops } = parsed.data;
        if (ops == null) {
          if (action === 'read')
            return boardAgentId == null ? { action } : { action, boardAgentId };
          if (action === 'join' && boardAgentId != null) return { action, boardAgentId };
          if (action === 'leave' && boardAgentId == null) return { action };
        }
        if (action === 'update' && boardAgentId != null && ops)
          return { action, boardAgentId, ops };
      }
      throw invalidInput();
    },
    execute(payload, call) {
      call.signal.throwIfAborted();
      const executionId = call.executionId && resolveExecution(call.executionId);
      if (!executionId)
        throw new AgentError(
          'WHITEBOARD_UNAVAILABLE',
          'No whiteboard is available for this execution.'
        );
      try {
        const input = payload as WhiteboardToolInput;
        const result = invoke(executionId, input);
        const eventData = whiteboardOperationEvent(input, result);
        const data = boardModelResult(input.action, result.data);
        return { data, content: JSON.stringify(data), ...(eventData ? { eventData } : {}) };
      } catch (error) {
        // The SDK's model error text does not carry generic internal details.
        if (error instanceof AgentError && error.code.startsWith('WHITEBOARD_') && error.details) {
          throw new AgentError(
            error.code,
            `${error.publicMessage} ${JSON.stringify(modelFields(error.details, ['boardId', 'opIndex', 'boardRevision', 'id', 'revision', 'limit', 'recoveryAgentId', 'ownBoardAgentId', 'followedBoardAgentId']))}`,
            { details: error.details }
          );
        }
        throw error;
      }
    }
  };
}

function boardModelResult(action: WhiteboardToolInput['action'], value: Record<string, unknown>) {
  const board = modelFields(value, ['boardAgentId', 'boardRevision', 'changed']);
  if (action === 'update')
    return {
      ...board,
      added: modelRows(value.added, (row) => modelFields(row, ['id', 'revision']))
    };
  if (action !== 'read') return board;
  return {
    ...board,
    entries: modelRows(value.entries, (row) => modelFields(row, ['id', 'revision', 'content'])),
    recentChanges: modelRows(value.recentChanges, (change) => ({
      ...modelFields(change, [
        'boardRevision',
        'actorAgentId',
        'at',
        'summary',
        'omittedOperations'
      ]),
      operations: modelRows(change.operations, (op) =>
        modelFields(op, ['op', 'id', 'content', 'contentTruncated'])
      )
    }))
  };
}
