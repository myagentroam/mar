import { describe, expect, it } from 'vitest';
import { cloneCoreJson } from '../../src/session/extension-checkpoint.js';
import { normalizeTodoItems, todoItemsFromSnapshot } from '../../src/session/todo.js';
import {
  CODE_STATE_LIMITS,
  applyCodeModeStateMutations,
  parseCodeModeStateMutations,
  restoreCodeModeState
} from '../../src/session/code-state.js';
import { TOOL_EXECUTION_LIMITS } from '../../src/tools/execution-limits.js';

describe('Session state facts', () => {
  it('copies JSON without prototype setters and rejects cyclic checkpoint values', () => {
    const source = JSON.parse('{"__proto__":{"safe":true},"values":[1,false,null]}');
    const copied = cloneCoreJson(source);
    expect(copied).toEqual(source);
    expect(copied).not.toBe(source);
    expect(Object.getPrototypeOf(copied)).toBe(Object.prototype);
    const cyclic: { self?: unknown } = {};
    cyclic.self = cyclic;
    expect(() => cloneCoreJson(cyclic)).toThrowError(
      expect.objectContaining({ code: 'MAR_AGENT_EXTENSION_DATA_INVALID' })
    );
  });

  it('normalizes todo facts and rejects malformed or conflicting snapshots', () => {
    const input = [{ id: 'one', step: '  Do work  ', status: 'in_progress' as const }];
    expect(todoItemsFromSnapshot({ revision: 1, items: input })).toEqual([
      { id: 'one', step: 'Do work', status: 'in_progress' }
    ]);
    expect(input[0]?.step).toBe('  Do work  ');
    expect(
      todoItemsFromSnapshot({ items: [...input, { ...input[0], id: 'two' }] })
    ).toBeUndefined();
    expect(() => normalizeTodoItems([...input, ...input])).toThrowError(
      expect.objectContaining({ code: 'MAR_AGENT_TOOL_INPUT_INVALID' })
    );
  });

  it('validates and applies code-state mutations, and reports malformed history as corrupt', () => {
    const mutations = parseCodeModeStateMutations([
      { operation: 'set', key: 'key', value: { nested: [1, 2] } }
    ]);
    const expected = [{ key: 'key', value: { nested: [1, 2] } }];
    expect(applyCodeModeStateMutations([], mutations)).toEqual(expected);
    expect(
      restoreCodeModeState([{ type: 'code.state.updated', payload: { mutations } }]).entries
    ).toEqual(expected);
    expect(() =>
      restoreCodeModeState([{ type: 'code.state.updated', payload: { mutations: null } }])
    ).toThrowError(expect.objectContaining({ code: 'MAR_AGENT_SESSION_CORRUPT' }));
    expect(() =>
      parseCodeModeStateMutations([{ operation: 'set', key: '', value: true }])
    ).toThrowError(expect.objectContaining({ code: 'MAR_AGENT_TOOL_INPUT_INVALID' }));
  });

  it('rejects a missing eviction even if a later deletion hides the overflow', () => {
    const entries = Array.from({ length: CODE_STATE_LIMITS.codeStateMaxEntries }, (_, i) => ({
      key: String(i),
      value: i
    }));
    const mutations = [
      { operation: 'set', key: 'extra', value: 1 },
      { operation: 'delete', key: '0' }
    ];
    expect(() =>
      restoreCodeModeState([{ type: 'code.state.updated', payload: { mutations } }], { entries })
    ).toThrowError(expect.objectContaining({ code: 'MAR_AGENT_SESSION_CORRUPT' }));
  });

  it('replays a recorded eviction at the old 128-key limit without accepting it on new writes', () => {
    const entries = Array.from({ length: 128 }, (_, i) => ({ key: String(i), value: i }));
    const mutations = [{ operation: 'set' as const, key: 'extra', value: 128, evictedKey: '1' }];
    expect(
      restoreCodeModeState([{ type: 'code.state.updated', payload: { mutations } }], { entries })
        .entries
    ).toEqual([entries[0], ...entries.slice(2), { key: 'extra', value: 128 }]);
    expect(() => applyCodeModeStateMutations(entries, mutations)).toThrow();
  });

  it('rejects a 257th key across types unless an existing key is evicted', () => {
    const entries = Array.from({ length: 256 }, (_, i) => ({ key: String(i), value: i }));
    const add = { operation: 'set' as const, key: 'fn', kind: 'function' as const, value: '()=>2' };
    expect(() => applyCodeModeStateMutations(entries, [add])).toThrowError(
      expect.objectContaining({ code: 'MAR_AGENT_TOOL_OUTPUT_LIMIT' })
    );
    const mutations = [{ ...add, evictedKey: '0' }];
    const updated = applyCodeModeStateMutations(entries, mutations);
    expect(updated).toHaveLength(256);
    expect(updated.at(-1)).toEqual({ key: 'fn', kind: 'function', value: '()=>2' });
    expect(
      restoreCodeModeState([{ type: 'code.state.updated', payload: { mutations } }], { entries })
        .entries
    ).toEqual(updated);
  });

  it('rejects an over-budget eviction even if a later deletion brings the batch under budget', () => {
    const entries = Array.from({ length: 128 }, (_, i) => ({
      key: String(i),
      value: i > 0 && i <= 16 ? 'x'.repeat(65000) : ''
    }));
    const mutations = [
      { operation: 'set', key: 'extra', value: 'x'.repeat(65000), evictedKey: '0' },
      { operation: 'delete', key: '1' }
    ];
    expect(() =>
      restoreCodeModeState([{ type: 'code.state.updated', payload: { mutations } }], { entries })
    ).toThrowError(expect.objectContaining({ code: 'MAR_AGENT_SESSION_CORRUPT' }));
  });

  it('rejects invalid eviction targets and corrupt recency permutations', () => {
    const set = { operation: 'set', key: 'one', value: 1 };
    const mutations = [set, { ...set, key: 'two' }];
    for (const payload of [
      { mutations: [set, { ...set, key: 'two', evictedKey: 'one' }] },
      { mutations: [{ ...set, evictedKey: 'one' }] },
      { mutations, recency: [0, 0] },
      { mutations, recency: [1] },
      { mutations, recency: [2, 0] },
      { mutations, snapshot: [{ ...set, evictedKey: 'other' }] }
    ])
      expect(() => restoreCodeModeState([{ type: 'code.state.updated', payload }])).toThrowError(
        expect.objectContaining({ code: 'MAR_AGENT_SESSION_CORRUPT' })
      );
  });

  it('accepts only explicit, unique own-property function paths in nested state', () => {
    for (const value of [
      {},
      [null, []],
      [{}, [['toString']]],
      [{ f: false }, [['f']]],
      [{ f: 'x=>x' }, [['f'], ['f']]],
      [{ f: 'x=>x' }, [[]]],
      [{ f: 'x=>x' }, [[1]]]
    ]) {
      const mutations = [{ operation: 'set', kind: 'tree', key: 'x', value }];
      expect(() =>
        restoreCodeModeState([{ type: 'code.state.updated', payload: { mutations } }])
      ).toThrowError(expect.objectContaining({ code: 'MAR_AGENT_SESSION_CORRUPT' }));
    }
  });

  it('rejects malformed function markers in code-state history', () => {
    for (const entry of [
      { kind: 'function', value: {} },
      { kind: 'function', value: ' ' },
      { kind: 'script', value: '() => 1' }
    ]) {
      const mutations = [{ operation: 'set', key: 'fn', ...entry }];
      expect(() =>
        restoreCodeModeState([{ type: 'code.state.updated', payload: { mutations } }])
      ).toThrowError(expect.objectContaining({ code: 'MAR_AGENT_SESSION_CORRUPT' }));
    }
  });

  it('shares the persisted state limits with the tool and rejects a key beyond the byte limit', () => {
    expect(TOOL_EXECUTION_LIMITS).toMatchObject(CODE_STATE_LIMITS);
    const key = 'x'.repeat(CODE_STATE_LIMITS.codeStateMaxKeyBytes);
    expect(parseCodeModeStateMutations([{ operation: 'delete', key }])).toEqual([
      { operation: 'delete', key }
    ]);
    expect(() =>
      parseCodeModeStateMutations([{ operation: 'delete', key: `${key}x` }])
    ).toThrowError(expect.objectContaining({ code: 'MAR_AGENT_TOOL_INPUT_INVALID' }));
  });
});
