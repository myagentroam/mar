import { describe, expect, it } from 'vitest';
import {
  execToolInput,
  parseExecInput,
  normalizeCommandUnicode
} from '../../src/tools/local/exec.js';
import { TOOL_EXECUTION_LIMITS } from '../../src/tools/execution-limits.js';

describe('exec input diagnostics', () => {
  it.each([
    [{ yieldMs: 1 }, 'object'],
    ['PRIVATE_VALUE', 'string'],
    [[], 'array'],
    [true, 'boolean'],
    [1.5, 'non-integer number'],
    [-1, 'negative integer']
  ] as const)('reports invalid argument types without echoing values %#', (yieldMs, kind) => {
    for (const name of ['run_command', 'run_command_wait'] as const) {
      const args =
        name === 'run_command' ? { command: 'unused', yieldMs } : { processId: 'p', yieldMs };
      expect(() => execToolInput(name, args)).toThrowError(
        expect.objectContaining({
          code: 'MAR_AGENT_TOOL_INPUT_INVALID',
          publicMessage: `Field 'yieldMs' must be an integer >= 0; received ${kind}.`
        })
      );
    }
  });

  it('rejects NUL in commands before dispatch without exposing the command', () => {
    expect(() => execToolInput('run_command', { command: '😀PRIVATE_VALUE\0suffix' })).toThrowError(
      expect.objectContaining({
        code: 'MAR_AGENT_TOOL_INPUT_INVALID',
        publicMessage:
          "Field 'command' must not contain NUL characters. First NUL at UTF-16 offset 15 (zero-based). Use literal text instead of NUL placeholders. This command was not started."
      })
    );
    expect(execToolInput('run_command', { command: 'literal \\0' })).toEqual({
      command: 'literal \\0'
    });
  });

  it('distinguishes a zero timeout from an invalid type', () => {
    expect(() => execToolInput('run_command', { command: 'unused', timeoutMs: 0 })).toThrowError(
      expect.objectContaining({
        publicMessage: "Field 'timeoutMs' must be an integer >= 1; received zero."
      })
    );
  });

  it.each([
    ['run_command', null, 'object'],
    ['run_command_wait', [], 'object'],
    ['run_command', {}, 'command'],
    ['run_command', { command: '   ' }, 'command'],
    ['run_command', { command: 123 }, 'command'],
    ['run_command', { command: 'test', cwd: false }, 'cwd'],
    ['run_command', { command: 'test', login: 'PRIVATE_VALUE' }, 'login'],
    ['run_command', { command: 'test', yieldMs: -1 }, 'yieldMs'],
    ['run_command', { command: 'test', timeoutMs: 0 }, 'timeoutMs'],
    ['run_command_wait', {}, 'processId'],
    ['run_command_wait', { processId: 123 }, 'processId'],
    ['run_command_wait', { processId: 'p', action: 'PRIVATE_VALUE' }, 'action'],
    ['run_command_wait', { processId: 'p', yieldMs: 1.5 }, 'yieldMs'],
    ['run_command_wait', { processId: 'p', action: 'write' }, 'data'],
    ['run_command_wait', { processId: 'p', action: 'write', data: false }, 'data']
  ] as const)('identifies the invalid field for %s %#', (name, input, field) => {
    let error: unknown;
    try {
      execToolInput(name, input);
    } catch (caught) {
      error = caught;
    }
    expect(error).toMatchObject({
      code: 'MAR_AGENT_TOOL_INPUT_INVALID',
      message: expect.stringContaining(field)
    });
    expect((error as Error).message).not.toBe('Exec input is invalid.');
    expect((error as Error).message).not.toContain('PRIVATE_VALUE');
  });

  it('describes allowed fields without echoing unknown names or parameter values', () => {
    let error: unknown;
    try {
      execToolInput('run_command', {
        command: 'PRIVATE_COMMAND',
        ['PRIVATE_FIELD'.repeat(1000)]: 'PRIVATE_VALUE'
      });
    } catch (caught) {
      error = caught;
    }
    expect(error).toMatchObject({
      code: 'MAR_AGENT_TOOL_INPUT_INVALID',
      message: expect.stringContaining('command')
    });
    const message = (error as Error).message;
    expect(message).toContain('Unexpected fields');
    expect(message).not.toContain('PRIVATE_');
    expect(message.length).toBeLessThan(200);
  });

  it('retains defaults, nullable option omission, empty stdin and numeric caps', () => {
    expect(
      execToolInput('run_command', {
        command: 'test',
        cwd: null,
        login: null,
        timeoutMs: null,
        yieldMs: null
      })
    ).toEqual({ command: 'test' });
    expect(
      execToolInput('run_command', { command: 'test', timeoutMs: 1e10, yieldMs: 1e10 })
    ).toEqual({
      command: 'test',
      timeoutMs: TOOL_EXECUTION_LIMITS.execMaxTimeoutMs,
      yieldMs: TOOL_EXECUTION_LIMITS.maxYieldMs
    });
    expect(
      execToolInput('run_command_wait', { processId: 'p', action: null, yieldMs: null })
    ).toEqual({
      action: 'poll',
      processId: 'p',
      yieldMs: 30_000
    });
    expect(execToolInput('run_command_wait', { processId: 'p', yieldMs: 1e10 })).toMatchObject({
      yieldMs: TOOL_EXECUTION_LIMITS.maxYieldMs
    });
    expect(
      execToolInput('run_command_wait', { processId: 'p', action: 'write', data: '' })
    ).toEqual({
      action: 'write',
      processId: 'p',
      data: ''
    });
    expect(execToolInput('run_command_wait', { processId: 'p', action: 'cancel' })).toEqual({
      action: 'cancel',
      processId: 'p'
    });
  });

  it.each([
    [0, 10_000],
    [1, 10_000],
    [9_999, 10_000],
    [10_000, 10_000],
    [30_001, 30_001],
    [300_000, 300_000],
    [600_000, 600_000],
    [600_001, 600_000]
  ])('normalizes %i ms to %i ms for both process waits', (yieldMs, expected) => {
    expect(execToolInput('run_command', { command: 'test', yieldMs })).toMatchObject({
      yieldMs: expected
    });
    expect(execToolInput('run_command_wait', { processId: 'p', yieldMs })).toMatchObject({
      yieldMs: expected
    });
  });

  it('also diagnoses the shared internal entry point without coercing action values', () => {
    expect(() => parseExecInput({ action: 'start' })).toThrow(/command/);
    expect(() => parseExecInput({ action: 'PRIVATE_VALUE' })).toThrow(/action/);
    expect(() => parseExecInput({ action: ['poll'], processId: 'p' })).toThrow(/action/);
    expect(parseExecInput({ action: 'start', command: 'test' })).toEqual({
      action: 'start',
      command: 'test'
    });
  });
});

describe('command Unicode compatibility', () => {
  const nul = String.fromCharCode(0);
  it('decodes only complete known suffixes without interpreting shell or JS syntax', () => {
    const input = { command: '字' + nul + '24{role} ' + nul + '60/' + nul + '60', yieldMs: 0 };
    expect(normalizeCommandUnicode(input)).toEqual({ command: '字${role} `/`', yieldMs: 0 });
    expect(input.command).toContain(nul);
  });
  it('supports common quoting and template characters with either hex case', () => {
    const parts = ['22', '27', '5C', '5c', '7B', '7d'];
    expect(normalizeCommandUnicode({ command: parts.map((hex) => nul + hex).join(' ') })).toEqual({
      command: [`"`, "'", '\\', '\\', '{', '}'].join(' ')
    });
  });
  it('does not turn encoded control characters or shell separators into command syntax', () => {
    for (const hex of ['09', '0a', '0D', '20', '26', '3b', '3C', '3e', '7C', '7f', 'ff']) {
      const input = { command: 'x' + nul + hex };
      expect(normalizeCommandUnicode(input)).toBe(input);
    }
  });
  it.each(['', '2', '00', '41', '24a', '60F', '2400', '600', '0024', '24 ' + nul + 'ff'])(
    'rejects unmatched or ambiguous suffix %# without partial conversion',
    (suffix) => {
      const input = { command: 'x' + nul + suffix };
      expect(normalizeCommandUnicode(input)).toBe(input);
      expect(() => execToolInput('run_command', normalizeCommandUnicode(input))).toThrowError(
        /NUL/
      );
    }
  );
  it('leaves literal escape sequences, valid commands and stdin untouched', () => {
    const input = { command: String.raw`echo \u000024 \x0060 \0`, data: nul + '24' };
    expect(normalizeCommandUnicode(input)).toBe(input);
    expect(
      execToolInput('run_command_wait', { processId: 'p', action: 'write', data: input.data })
    ).toMatchObject({ data: input.data });
  });
});
