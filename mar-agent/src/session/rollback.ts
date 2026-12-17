import { AgentError } from '../error.js';
import { isAgentEvent, isForkBoundary } from './record-projection.js';
import type { SessionRecord } from './store/types.js';
import { isHistoryUserInput } from './user-history.js';

type UserInputIdentity = {
  readonly recordId?: string;
  readonly sequence: number;
  readonly clientMessageId?: string;
};

type RollbackUserInput = {
  readonly turn: { readonly id: string } | { readonly firstClientMessageId: string };
  readonly previousTurnId: string | null;
  /** Match a Host-owned message ID against the SDK's public user input identity, not its body. */
  readonly matchesInput?: (input: UserInputIdentity, first: boolean) => boolean;
};

export type AgentSessionRollbackInput =
  | {
      readonly boundaryTurnId: string | null;
      readonly beforeInput?: never;
      readonly beforeUserInput?: never;
    }
  | {
      readonly boundaryTurnId?: never;
      readonly beforeInput: { readonly turnId: string; readonly clientMessageId: string };
      readonly beforeUserInput?: never;
    }
  | {
      readonly boundaryTurnId?: never;
      readonly beforeInput?: never;
      readonly beforeUserInput: RollbackUserInput;
    };

function invalidTarget(): AgentError {
  return new AgentError(
    'MAR_AGENT_ROLLBACK_TARGET_INVALID',
    'Session rollback target was not found or is ambiguous.'
  );
}

// A branch created before any user input has an origin notice outside all turns.
// Rollback removes turns, unlike clear; never retain a notice attached to a removed turn.
function initialBoundary(records: readonly SessionRecord[]): number {
  const origin = records[1];
  return origin?.turnId === undefined && isForkBoundary(origin) ? 1 : 0;
}

/** Resolve the retained prefix only from records read under the Session maintenance lease. */
export function rollbackBoundaryIndex(
  records: readonly SessionRecord[],
  input: AgentSessionRollbackInput
): number {
  if (input.beforeUserInput !== undefined) {
    if (input.boundaryTurnId !== undefined || input.beforeInput !== undefined)
      throw invalidTarget();
    return userMessageBoundaryIndex(records, input.beforeUserInput);
  }
  if (input.beforeInput !== undefined) {
    const target = input.beforeInput;
    if (
      input.boundaryTurnId !== undefined ||
      target === null ||
      typeof target !== 'object' ||
      typeof target.turnId !== 'string' ||
      !target.turnId.trim() ||
      typeof target.clientMessageId !== 'string' ||
      !target.clientMessageId.trim()
    )
      throw invalidTarget();
    let firstInput = -1;
    let selected = -1;
    for (const [index, record] of records.entries()) {
      if (record.type !== 'turn.user' || record.turnId !== target.turnId) continue;
      if (firstInput < 0) firstInput = index;
      const payload = record.payload;
      if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) continue;
      if ((payload as Record<string, unknown>).clientMessageId !== target.clientMessageId) continue;
      if (selected >= 0) throw invalidTarget();
      selected = index;
    }
    if (selected < 0) throw invalidTarget();
    // The initial input owns execution-start records; subsequent inputs own only their tail.
    return (
      (selected === firstInput
        ? records.findIndex((record) => record.turnId === target.turnId)
        : selected) - 1
    );
  }
  if (input.boundaryTurnId === null) return initialBoundary(records);
  if (typeof input.boundaryTurnId !== 'string' || !input.boundaryTurnId.trim())
    throw invalidTarget();
  const index = records.findLastIndex((record) => record.turnId === input.boundaryTurnId);
  if (index < 0) throw invalidTarget();
  return index;
}

function userMessageBoundaryIndex(
  records: readonly SessionRecord[],
  target: RollbackUserInput
): number {
  const turn = target?.turn;
  if (turn === undefined || turn === null || typeof turn !== 'object') throw invalidTarget();
  let turnId = 'id' in turn ? turn.id : undefined;
  const firstClientMessageId =
    'firstClientMessageId' in turn ? turn.firstClientMessageId : undefined;
  if (!(turnId || firstClientMessageId)) throw invalidTarget();
  const previousByTurn = new Map<string, string | null>();
  const firstInputs = new Set<string>();
  let previous: string | null = null;
  // Use the same visible facts as Catalog history, without projecting events, text or resources.
  for (const record of records) {
    const id = record.turnId;
    if (id === undefined) continue;
    const user = isHistoryUserInput(record);
    if (
      !previousByTurn.has(id) &&
      (user || (isAgentEvent(record.payload) && record.payload.turnId === id))
    ) {
      previousByTurn.set(id, previous);
      previous = id;
      if (firstClientMessageId === undefined && id === turnId) break;
    }
    if (firstClientMessageId !== undefined && user && !firstInputs.has(id)) {
      firstInputs.add(id);
      if (record.payload.clientMessageId === firstClientMessageId) {
        if (turnId !== undefined) throw invalidTarget();
        turnId = id;
      }
    }
  }
  if (turnId === undefined || previousByTurn.get(turnId) !== target.previousTurnId)
    throw invalidTarget();

  let predecessorEnd = target.previousTurnId === null ? initialBoundary(records) : -1;
  let reachedTurn = false;
  let selected: { index: number; first: boolean; clientMessageId?: string } | undefined;
  let first = true;
  const clientMessageCounts = new Map<string, number>();
  for (const [index, record] of records.entries()) {
    if (record.turnId !== turnId) {
      if (!reachedTurn && record.turnId === target.previousTurnId) predecessorEnd = index;
      continue;
    }
    reachedTurn = true;
    if (!isHistoryUserInput(record)) continue;
    const clientMessageId =
      typeof record.payload.clientMessageId === 'string'
        ? record.payload.clientMessageId
        : undefined;
    if (clientMessageId !== undefined)
      clientMessageCounts.set(clientMessageId, (clientMessageCounts.get(clientMessageId) ?? 0) + 1);
    if (
      target.matchesInput === undefined ||
      target.matchesInput(
        {
          sequence: record.sequence,
          ...(record.payload.deferred === true ? { recordId: record.recordId } : {}),
          ...(clientMessageId === undefined ? {} : { clientMessageId })
        },
        first
      )
    ) {
      if (selected !== undefined) throw invalidTarget();
      selected = { index, first, ...(clientMessageId === undefined ? {} : { clientMessageId }) };
    }
    first = false;
  }
  if (selected === undefined || predecessorEnd < 0) throw invalidTarget();
  if (selected.first) return predecessorEnd;
  if (!selected.clientMessageId?.trim() || clientMessageCounts.get(selected.clientMessageId) !== 1)
    throw invalidTarget();
  return selected.index - 1;
}
