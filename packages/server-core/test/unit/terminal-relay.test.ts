import { openCliTerminal } from '../../src/cli-terminal.js';
import { describe, expect, it, vi } from 'vitest';
import { NodeRequestError } from '../../src/node-request-error.js';
import { TerminalRelayService } from '../../src/terminal-relay-service.js';

describe('public Terminal relay', () => {
  it('resolves the target environment for both shell modes but not a copy worker', async () => {
    const user = { userId: 7, sessionHash: 'run' };
    const requestNode = vi.fn().mockResolvedValue({ terminal: { id: 't' } });
    const resolve = vi.fn().mockResolvedValue({ PROJECT: 'example' });
    const environment = vi.fn().mockResolvedValue({ MAR_USERNAME: 'example' });
    const deps = {
      nodeControl: { requestNode },
      secrets: { resolve },
      userCredentials: { environment },
      publicOrigin: undefined
    };
    for (const command of [undefined, 'pwd']) {
      expect(
        await openCliTerminal(deps, user, { nodeId: 'target', rows: 24, cols: 80, command })
      ).toBe('t');
      expect(requestNode).toHaveBeenLastCalledWith(
        'target',
        command ? 'terminal.command.open' : 'terminal.open',
        expect.objectContaining({
          secretEnvironment: { PROJECT: 'example', MAR_USERNAME: 'example' }
        }),
        user
      );
    }
    const copy = { mode: 'read' as const, path: '/tmp/file' };
    await openCliTerminal(deps, user, { nodeId: 'target', copy });
    expect(requestNode).toHaveBeenLastCalledWith('target', 'terminal.copy.open', { copy }, user);
    expect(resolve.mock.calls).toEqual([
      [7, 'target'],
      [7, 'target']
    ]);
    expect(environment.mock.calls).toEqual([
      [user, undefined],
      [user, undefined]
    ]);
  });
  it('limits a delegated carrier to one ticket and retires abandoned terminals', async () => {
    vi.useFakeTimers();
    const requestNode = vi.fn(async () => ({ grant: 'node-grant' }));
    const relay = new TerminalRelayService({ authorizeNodeRequest: async () => true, requestNode });
    const user = { userId: 7, sessionHash: 'run' };
    const target = { nodeId: 'n', terminalId: 't', user, cli: true };
    try {
      const normal = relay.createTicket(target);
      expect(relay.delegatedAttachment(normal.ticket, 'n')).toBeUndefined();
      const { ticket } = relay.createTicket({ ...target, delegated: true });
      expect(relay.delegatedAttachment(ticket, 'other')).toBeUndefined();
      const open = relay.delegatedAttachment(ticket, 'n')!;
      const owner = new AbortController();
      expect(await open(owner.signal)).toMatchObject({ grant: 'node-grant' });
      expect(await open(owner.signal)).toBeUndefined();
      expect(requestNode).toHaveBeenCalledWith(
        'n',
        'terminal.attach.authorize',
        expect.objectContaining({ terminalId: 't', closeOnDisconnect: true }),
        user,
        undefined,
        expect.any(AbortSignal)
      );
      owner.abort();
      expect(requestNode).toHaveBeenLastCalledWith(
        'n',
        'terminal.close',
        { terminalId: 't' },
        user
      );
      relay.createTicket({ ...target, terminalId: 'unused', delegated: true });
      await vi.advanceTimersByTimeAsync(30001);
      expect(requestNode).toHaveBeenLastCalledWith(
        'n',
        'terminal.close',
        { terminalId: 'unused' },
        user
      );
      expect(requestNode).toHaveBeenCalledTimes(3);
    } finally {
      relay.close();
      vi.useRealTimers();
    }
  });
  it.each([undefined, 'workspace-1'])(
    'forwards the ticket scope %s to Node stream preparation',
    async (workspaceId) => {
      const nodeId = 'node-1';
      const user = { userId: 1, sessionHash: 'login' };
      const requestNode = vi.fn(async () => ({ grant: 'node-grant' }));
      const relay = new TerminalRelayService({
        authorizeNodeRequest: async () => true,
        requestNode
      });
      try {
        const workspace = workspaceId === undefined ? {} : { workspaceId };
        const { ticket } = relay.createTicket({ nodeId, terminalId: 'job', user, ...workspace });
        expect(
          await relay.authorizeStream(ticket, nodeId, user, false, new AbortController().signal)
        ).toEqual({
          grant: 'node-grant',
          revoked: expect.any(AbortSignal)
        });
        expect(requestNode).toHaveBeenCalledExactlyOnceWith(
          nodeId,
          'terminal.attach.authorize',
          {
            terminalId: 'job',
            afterSequence: 0,
            readonly: false,
            ...workspace
          },
          { ...user, ...workspace },
          undefined,
          expect.any(AbortSignal)
        );
      } finally {
        relay.close();
      }
    }
  );

  it('binds a one-time ticket to its Node, login, and client kind', async () => {
    const nodeId = 'node-1';
    const user = { userId: 1, sessionHash: 'login' };
    const requestNode = vi.fn(async () => ({ grant: 'computer-grant' }));
    const relay = new TerminalRelayService({ authorizeNodeRequest: async () => true, requestNode });
    const signal = new AbortController().signal;
    try {
      const { ticket } = relay.createTicket({
        nodeId,
        terminalId: 'desktop',
        user,
        cli: true,
        computer: true
      });
      expect(await relay.authorizeStream(ticket, 'other-node', user, true, signal)).toBeUndefined();
      expect(
        await relay.authorizeStream(
          ticket,
          nodeId,
          { ...user, sessionHash: 'other-login' },
          true,
          signal
        )
      ).toBeUndefined();
      expect(await relay.authorizeStream(ticket, nodeId, user, false, signal)).toBeUndefined();
      expect(requestNode).not.toHaveBeenCalled();
      const result = await relay.authorizeStream(ticket, nodeId, user, true, signal);
      expect(result).toMatchObject({ grant: 'computer-grant' });
      expect(requestNode).toHaveBeenCalledExactlyOnceWith(
        nodeId,
        'computer.use.attach',
        {
          terminalId: 'desktop',
          readonly: false,
          afterSequence: 0,
          closeOnDisconnect: true
        },
        user,
        undefined,
        expect.any(AbortSignal)
      );
      expect(await relay.authorizeStream(ticket, nodeId, user, true, signal)).toBeUndefined();
      const other = relay.createTicket({ nodeId: 'node-2', terminalId: 'shell', user });
      relay.disconnectNode(nodeId);
      expect(result && 'revoked' in result && result.revoked.aborted).toBe(true);
      expect(
        await relay.authorizeStream(other.ticket, 'node-2', user, false, signal)
      ).toMatchObject({ grant: 'computer-grant' });
    } finally {
      relay.close();
    }
  });

  it('expires unused tickets and preserves deterministic Node errors', async () => {
    vi.useFakeTimers();
    const nodeId = 'node-1';
    const user = { userId: 1, sessionHash: 'login' };
    const requestNode = vi.fn(async () => {
      throw new Error('TERMINAL_WORKSPACE_MISMATCH');
    });
    const relay = new TerminalRelayService({ authorizeNodeRequest: async () => true, requestNode });
    const signal = new AbortController().signal;
    const issue = () => relay.createTicket({ nodeId, terminalId: 'shell', user });
    try {
      const expired = issue();
      vi.advanceTimersByTime(30_000);
      expect(
        await relay.authorizeStream(expired.ticket, nodeId, user, false, signal)
      ).toBeUndefined();
      expect(requestNode).not.toHaveBeenCalled();
      expect(await relay.authorizeStream(issue().ticket, nodeId, user, false, signal)).toEqual({
        code: 'TERMINAL_WORKSPACE_MISMATCH'
      });
      expect(relay.countSession(user.sessionHash)).toBe(0);
    } finally {
      relay.close();
      vi.useRealTimers();
    }
  });

  it('preserves a Node ownership denial without granting a read-only stream', async () => {
    const nodeId = 'node-1';
    const workspaceId = 'workspace-1';
    const user = { userId: 2, sessionHash: 'login' };
    const requestNode = vi.fn(async () => {
      throw new NodeRequestError(
        { error: 'TERMINAL_OWNER_REQUIRED', message: 'The caller does not own the terminal.' },
        'request-1234',
        'node'
      );
    });
    const relay = new TerminalRelayService({ authorizeNodeRequest: async () => true, requestNode });
    try {
      const { ticket } = relay.createTicket({
        nodeId,
        workspaceId,
        terminalId: 'shell',
        user,
        readonly: true
      });
      expect(
        await relay.authorizeStream(ticket, nodeId, user, false, new AbortController().signal)
      ).toEqual({ code: 'TERMINAL_OWNER_REQUIRED' });
      expect(relay.countSession(user.sessionHash)).toBe(0);
    } finally {
      relay.close();
    }
  });

  it('discards a late Node grant after an in-flight attachment loses access', async () => {
    const nodeId = 'node-1';
    const workspaceId = 'workspace-1';
    const user = { userId: 1, sessionHash: 'login' };
    const pending = Promise.withResolvers<{ grant: string }>();
    const requestNode = vi.fn(() => pending.promise);
    const authorizeNodeRequest = vi.fn(async () => true);
    const relay = new TerminalRelayService({ authorizeNodeRequest, requestNode });
    try {
      const { ticket } = relay.createTicket({ nodeId, workspaceId, terminalId: 'shell', user });
      const open = relay.authorizeStream(ticket, nodeId, user, false, new AbortController().signal);
      authorizeNodeRequest.mockResolvedValue(false);
      await relay.revalidateAuthorizations({ nodeId, workspaceId: 'unrelated' });
      expect(authorizeNodeRequest).not.toHaveBeenCalled();
      await relay.revalidateAuthorizations({ nodeId, workspaceId });
      expect(authorizeNodeRequest).toHaveBeenCalledExactlyOnceWith(
        user.userId,
        nodeId,
        'terminal.attach.authorize',
        {},
        workspaceId
      );
      pending.resolve({ grant: 'late-node-grant' });
      expect(await open).toEqual({ code: 'NODE_STREAM_UNAVAILABLE' });
      expect(relay.countSession(user.sessionHash)).toBe(0);
    } finally {
      relay.close();
    }
  });

  it('uses the same session limit for in-flight Relay authorization and Direct attachments', async () => {
    const nodeId = 'node-1';
    const user = { userId: 1, sessionHash: 'login' };
    const pending = Promise.withResolvers<{ grant: string }>();
    const requestNode = vi.fn(() => pending.promise);
    const relay = new TerminalRelayService({ authorizeNodeRequest: async () => true, requestNode });
    relay.setDirectCoordination({
      directCount: (session) => (session === user.sessionHash ? 9 : 0)
    });
    const controller = new AbortController();
    const issue = () => relay.createTicket({ nodeId, terminalId: 'shell', user });
    try {
      const first = relay.authorizeStream(issue().ticket, nodeId, user, false, controller.signal);
      const second = issue();
      expect(
        await relay.authorizeStream(
          second.ticket,
          nodeId,
          user,
          false,
          new AbortController().signal
        )
      ).toEqual({ code: 'NODE_STREAM_LIMIT' });
      controller.abort();
      pending.resolve({ grant: 'node-grant' });
      expect(await first).toEqual({ code: 'NODE_STREAM_UNAVAILABLE' });
      expect(
        await relay.authorizeStream(
          second.ticket,
          nodeId,
          user,
          false,
          new AbortController().signal
        )
      ).toMatchObject({ grant: 'node-grant' });
    } finally {
      relay.close();
    }
  });
});
