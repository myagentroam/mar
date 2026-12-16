import { describe, expect, it, vi } from 'vitest';
import { parseMarpa, personalAgentTools } from '../../src/runner/mar-agent/personal-agent-tools.js';

describe('Personal agent command boundary', () => {
  it('accepts only a single typed command with no caller-controlled authority', () => {
    expect(
      parseMarpa(['agents', 'view', '--node', 'n', '--workspace', 'w', '--session', 's'])
    ).toEqual({ action: 'view', nodeId: 'n', workspaceId: 'w', sessionId: 's' });
    expect(
      parseMarpa(['agents', 'list', '--node', 'n', '--workspace', 'w', '--workspace', 'x'])
    ).toBeUndefined();
    for (const args of [
      ['--help', 'nodes'],
      ['nodes', '--user', '1'],
      ['agents', 'nodes'],
      ['send'],
      ['agents', 'list'],
      ['nodes', ';', 'ls'],
      ['agents', 'approval', 'decide']
    ])
      expect(parseMarpa(args)).toBeUndefined();
  });
  it('requires one exact history selector', () => {
    const args = ['agents', 'history', '--node', 'n', '--workspace', 'w', '--session', 's'];
    expect(parseMarpa([...args, '--turn', 't'])).toMatchObject({ action: 'history', turnId: 't' });
    expect(parseMarpa([...args, '--input', 'b'])).toMatchObject({
      action: 'history',
      clientMessageId: 'b'
    });
    expect(parseMarpa([...args, '--input', 'b', '--turn', 't'])).toBeUndefined();
    expect(parseMarpa([...args, '--message', 'r', '--input', 'b'])).toBeUndefined();
    expect(parseMarpa(args)).toBeUndefined();
  });
  it('does not use the relay for help or invalid input and passes cancellation to reads', async () => {
    const invoke = vi.fn(async () => ({ nodes: [] }));
    const extension = personalAgentTools('session', invoke);
    const ctx = { sessionId: 'session', signal: new AbortController().signal };
    const call = (argv: string[]) =>
      extension.executeTool!({ name: 'marpa', arguments: { argv } } as never, ctx as never);
    expect(await call(['--help'])).toMatchObject({
      content: expect.stringContaining('marpa nodes')
    });
    await expect(call(['arbitrary'])).rejects.toThrow();
    expect(invoke).not.toHaveBeenCalled();
    expect(await call(['nodes'])).toEqual({ content: '{"nodes":[]}' });
    expect(invoke).toHaveBeenCalledWith({ action: 'nodes' }, ctx.signal);
  });
});
it('requires inspecting the same approval and consumes that inspection on uncertain delivery', async () => {
  const invoke = vi
    .fn()
    .mockResolvedValueOnce({ details: { command: 'pwd' } })
    .mockRejectedValueOnce(new Error('timeout'));
  const extension = personalAgentTools('session', invoke);
  const call = (verb: string, id = 'a') =>
    extension.executeTool!(
      {
        name: 'marpa',
        arguments: {
          argv: [
            'agents',
            'approval',
            verb,
            '--node',
            'n',
            '--workspace',
            'w',
            '--session',
            's',
            '--run',
            'r',
            '--approval',
            id,
            ...(verb === 'decide' ? ['--decision', 'approve'] : [])
          ]
        }
      } as never,
      { sessionId: 'session', signal: new AbortController().signal } as never
    );
  await expect(call('decide')).rejects.toThrow('Inspect');
  await call('show');
  await expect(call('decide', 'b')).rejects.toThrow('Inspect');
  await expect(call('decide')).rejects.toThrow('timeout');
  await expect(call('decide')).rejects.toThrow('already attempted');
  await call('show');
  await expect(call('decide')).rejects.toThrow('already attempted');
  expect(invoke).toHaveBeenCalledTimes(3);
});
