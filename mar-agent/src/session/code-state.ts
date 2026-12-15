import { AgentError } from '../error.js';

export interface CodeModeStateEntry {
  readonly key: string;
  readonly value: unknown;
  /** Only tagged entries contain guest function source. JSON values never carry this tag themselves. */
  readonly kind?: 'function' | 'tree';
}

/** Only entries determine conflicts. The checkpoint ID identifies the recovery baseline. */
export interface CodeModeStateSnapshot {
  readonly entries: CodeModeStateEntry[];
  /** Oldest first. Omitted when identical to insertion order. Not a value conflict. */
  readonly recency?: readonly string[];
  readonly compactRecordId?: string;
}

export type CodeModeStateMutation =
  | ({ readonly operation: 'set'; readonly evictedKey?: string } & CodeModeStateEntry)
  | { readonly operation: 'delete'; readonly key: string };

export const CODE_STATE_LIMITS = Object.freeze({
  codeStateMaxEntries: 256,
  codeStateMaxMutations: 128,
  codeStateMaxKeyBytes: 256,
  codeStateMaxValueBytes: 65_536,
  codeStateMaxTotalBytes: 1_048_576
});
const limits = CODE_STATE_LIMITS;

type StateRecord = { readonly type: string; readonly payload: unknown };

export function parseCodeModeStateMutations(value: unknown): CodeModeStateMutation[] {
  // Long cells emit a bounded delta: remove old slots, then write final values.
  const capacity = limits.codeStateMaxEntries;
  if (!Array.isArray(value) || value.length > 2 * capacity) throw invalidState();
  if (value.length > limits.codeStateMaxMutations) {
    const removed = new Set<string>();
    const written = new Set<string>();
    for (const item of value) {
      if (!isObject(item) || !validKey(item.key) || 'evictedKey' in item) throw invalidState();
      if (item.operation === 'delete' && written.size) throw invalidState();
      const keys = item.operation === 'set' ? written : removed;
      if (keys.size === capacity || keys.has(item.key)) throw invalidState();
      keys.add(item.key);
    }
  }
  return value.map((item) => {
    if (!isObject(item) || !validKey(item.key)) throw invalidState();
    if (
      item.operation === 'delete' &&
      Object.keys(item).every((key) => ['operation', 'key'].includes(key))
    )
      return { operation: 'delete', key: item.key };
    if (
      item.operation === 'set' &&
      Object.keys(item).every((key) =>
        ['operation', 'key', 'value', 'kind', 'evictedKey'].includes(key)
      ) &&
      Object.prototype.hasOwnProperty.call(item, 'value')
    ) {
      const entry = cloneEntry(item.key, item.value, item.kind);
      if (!('evictedKey' in item)) return { operation: 'set', ...entry };
      if (!validKey(item.evictedKey) || item.key === item.evictedKey) throw invalidState();
      return { operation: 'set', ...entry, evictedKey: item.evictedKey };
    }
    throw invalidState();
  });
}

/** Compact and periodic snapshots share one bounded, ordered set-only representation. */
export function codeModeSnapshot(entries: readonly CodeModeStateEntry[]) {
  return entries.map((entry) => ({ operation: 'set' as const, ...entry }));
}

export function restoreCodeModeSnapshot(value: unknown): CodeModeStateEntry[] {
  // Before Code Mode persistence a Compact baseline had no code field and reset state.
  if (value === undefined) return [];
  try {
    const snapshot = parseCodeModeStateMutations(value);
    if (snapshot.some((entry) => entry.operation !== 'set' || entry.evictedKey !== undefined))
      throw invalidState();
    const entries = applyCodeModeStateMutations([], snapshot);
    if (entries.length !== snapshot.length) throw invalidState();
    return entries;
  } catch (error) {
    if (error instanceof AgentError) throw corruptState(error);
    throw error;
  }
}

export function parseCodeModeTouches(value: unknown): string[] {
  if (value === undefined) return [];
  if (
    !Array.isArray(value) ||
    value.length > limits.codeStateMaxEntries ||
    !value.every(validKey) ||
    new Set(value).size !== value.length
  )
    throw invalidState();
  return [...value];
}

/** Merge this cell's last touches into the writer's order, not its stale starting order.
 * Store a permutation of entry positions, never another copy of the keys or their values. */
export function codeModeRecency(
  entries: readonly CodeModeStateEntry[],
  previous: readonly string[] | undefined,
  touches: readonly string[] = []
) {
  const indices = new Map(entries.map(({ key }, i) => [key, i]));
  const ordered = new Set(previous?.filter((key) => indices.has(key)));
  for (const key of indices.keys()) ordered.add(key);
  for (const key of touches) {
    if (!indices.has(key)) continue;
    ordered.delete(key);
    ordered.add(key);
  }
  const order = Array.from(ordered, (key) => indices.get(key)!);
  return order.every((index, i) => index === i) ? undefined : order;
}

function orderedSnapshot(entries: CodeModeStateEntry[], order: unknown): CodeModeStateSnapshot {
  if (order === undefined) return { entries };
  if (
    !Array.isArray(order) ||
    order.length !== entries.length ||
    new Set(order).size !== entries.length ||
    !order.every((i) => Number.isInteger(i) && i >= 0 && i < entries.length)
  )
    throw corruptState();
  return { entries, recency: order.map((i) => entries[i]!.key) };
}

/** Recover value and access order together, including a read-only cell's promotion. */
export function restoreCodeModeState(
  records: readonly StateRecord[],
  initialState: CodeModeStateSnapshot = { entries: [] }
): CodeModeStateSnapshot {
  let state = initialState;
  for (const record of records) {
    if (record.type !== 'code.state.updated') continue;
    if (
      !isObject(record.payload) ||
      !Object.keys(record.payload).every(
        (key) => key === 'mutations' || key === 'snapshot' || key === 'recency'
      )
    )
      throw corruptState();
    try {
      const mutations = parseCodeModeStateMutations(record.payload.mutations);
      const entries =
        record.payload.snapshot === undefined
          ? applyMutations(state.entries, mutations, true)
          : restoreCodeModeSnapshot(record.payload.snapshot);
      state = orderedSnapshot(entries, record.payload.recency);
    } catch (error) {
      if (error instanceof AgentError) throw corruptState(error);
      throw error;
    }
  }
  return state;
}

export function restoreCodeModeBaseline(code: unknown, order: unknown) {
  return orderedSnapshot(restoreCodeModeSnapshot(code), order);
}

export function applyCodeModeStateMutations(
  entries: readonly CodeModeStateEntry[],
  mutations: readonly CodeModeStateMutation[]
): CodeModeStateEntry[] {
  return applyMutations(entries, mutations, false);
}

function applyMutations(
  entries: readonly CodeModeStateEntry[],
  mutations: readonly CodeModeStateMutation[],
  replay: boolean
): CodeModeStateEntry[] {
  // Bound every intermediate state, not just the final batch. Charge each entry
  // and its separator without re-serializing the whole snapshot for every set.
  const state = new Map<string, { entry: CodeModeStateEntry; size: number }>();
  let bytes = 2; // []
  const put = ({ key, value, kind }: CodeModeStateEntry) => {
    const entry = cloneEntry(key, value, kind);
    const size = Buffer.byteLength(JSON.stringify(entry));
    const previous = state.get(key);
    bytes += size - (previous?.size ?? 0);
    if (!previous && state.size) bytes++;
    if (bytes > limits.codeStateMaxTotalBytes)
      throw new AgentError('MAR_AGENT_TOOL_OUTPUT_LIMIT', 'Code Mode state is too large.');
    state.set(key, { entry, size });
    if (state.size > limits.codeStateMaxEntries)
      throw new AgentError('MAR_AGENT_TOOL_OUTPUT_LIMIT', 'Code Mode state has too many entries.');
  };
  const remove = (key: string) => {
    const previous = state.get(key);
    if (!previous) return false;
    state.delete(key);
    bytes -= previous.size + (state.size ? 1 : 0);
    return true;
  };
  for (const entry of entries) put(entry);
  for (const mutation of mutations) {
    if (mutation.operation === 'delete') remove(mutation.key);
    else {
      // Replay the exact victim observed in the cell, never choose one during recovery.
      if (mutation.evictedKey !== undefined) {
        // Older journals recorded a victim at the former 128-key limit.
        const legacy = replay && state.size === 128;
        if (
          (!legacy && state.size !== limits.codeStateMaxEntries) ||
          state.has(mutation.key) ||
          !remove(mutation.evictedKey)
        )
          throw invalidState();
      }
      put(mutation);
    }
  }
  return Array.from(state.values(), ({ entry }) => entry);
}

function validKey(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    Buffer.byteLength(value) <= limits.codeStateMaxKeyBytes
  );
}

function cloneEntry(key: string, value: unknown, kind: unknown): CodeModeStateEntry {
  if (
    kind !== undefined &&
    kind !== 'tree' &&
    (kind !== 'function' || typeof value !== 'string' || !value.trim())
  )
    throw invalidState();
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value);
  } catch {
    throw invalidState();
  }
  if (serialized === undefined || Buffer.byteLength(serialized) > limits.codeStateMaxValueBytes)
    throw invalidState();
  const copy = JSON.parse(serialized);
  // A tree is [JSON, own-property paths to function sources]. No scanning for
  // markers in arbitrary user data, and no source evaluation in the store.
  if (kind === 'tree') {
    if (!Array.isArray(copy) || copy.length !== 2 || !Array.isArray(copy[1]) || !copy[1].length)
      throw invalidState();
    const paths = new Set<string>();
    for (const path of copy[1]) {
      if (!Array.isArray(path) || !path.length) throw invalidState();
      let node = copy[0];
      for (const part of path) {
        if (
          typeof part !== 'string' ||
          !node ||
          typeof node !== 'object' ||
          !Object.hasOwn(node, part)
        )
          throw invalidState();
        node = node[part];
      }
      const id = JSON.stringify(path);
      if (typeof node !== 'string' || !node.trim() || paths.has(id)) throw invalidState();
      paths.add(id);
    }
  }
  return { key, value: copy, ...(kind === 'function' || kind === 'tree' ? { kind } : {}) };
}

function invalidState() {
  return new AgentError('MAR_AGENT_TOOL_INPUT_INVALID', 'Code Mode state mutation is invalid.');
}

function corruptState(cause?: AgentError) {
  return new AgentError('MAR_AGENT_SESSION_CORRUPT', 'Code Mode state is corrupt.', { cause });
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
