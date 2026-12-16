import { it, expect, vi } from 'vitest';
import { NodeRequestError } from '../../src/node-request-error.js';
import { PersonalAgentService } from '../../src/personal-agent-service.js';
const source = { source: 'MANUAL' as const, userId: 3, conversationId: 'chat', revision: 7 };
function fixture() {
  const execute = vi.fn().mockResolvedValue([[{ template_id: 'tpl' }]]);
  const directory = {
    nodes: vi.fn(async () => [{ id: 'node', name: 'Home', connected: true }]),
    workspaces: vi.fn(async () => [{ id: 'workspace', displayName: 'Documents' }]),
    authorizeConversation: vi.fn(async () => true),
    requestNode: vi
      .fn()
      .mockResolvedValue({ view: 'marctl', session: { id: 's' }, workspaceId: 'w' })
  };
  return { service: new PersonalAgentService({ execute } as never, directory), execute, directory };
}
it('checks the source binding and template on each operation, including scheduled reads', async () => {
  const { service, execute, directory } = fixture();
  const read = () =>
    service.invoke('host', { ...source, command: { action: 'workspaces', query: 'docs' } });
  expect(await read()).toEqual({ workspaces: [], truncated: false });
  expect(execute).toHaveBeenCalledWith(expect.stringContaining('p.revision=?'), [
    3,
    'host',
    'chat',
    7
  ]);
  execute.mockResolvedValueOnce([[]]);
  await expect(read()).rejects.toThrow('RESOURCE_ACCESS_DENIED');
  directory.authorizeConversation.mockResolvedValueOnce(false);
  await expect(read()).rejects.toThrow('RESOURCE_ACCESS_DENIED');
  expect(directory.nodes).toHaveBeenCalledTimes(1);
});
it('uses a scoped public session view, never a foreign workspace or raw runner response', async () => {
  const { service, directory } = fixture();
  const read = () =>
    service.invoke('host', {
      ...source,
      command: { action: 'view', nodeId: 'n', workspaceId: 'w', sessionId: 's' }
    });
  expect(await read()).toMatchObject({ session: { id: 's' } });
  expect(directory.requestNode).toHaveBeenCalledWith(
    'n',
    'session.get',
    { sessionId: 's', registeredOnly: true, workspaceId: 'w', view: 'marctl' },
    expect.objectContaining({ workspaceId: 'w', userId: 3 })
  );
  directory.requestNode.mockResolvedValueOnce({
    view: 'marctl',
    workspaceId: 'other',
    session: { id: 's' }
  });
  await expect(read()).rejects.toThrow('NODE_RESPONSE_INVALID');
  directory.requestNode.mockResolvedValueOnce({ session: { id: 's' } });
  await expect(read()).rejects.toThrow('NODE_RESPONSE_INVALID');
});
it('rejects legacy, mismatched and cross-session results instead of reading the latest reply', async () => {
  const { service, directory } = fixture();
  const read = () =>
    service.invoke('host', {
      ...source,
      command: {
        action: 'history',
        nodeId: 'n',
        workspaceId: 'w',
        sessionId: 's',
        clientMessageId: 'B'
      }
    });
  await expect(read()).rejects.toThrow('CAPABILITY_VERSION_UNSUPPORTED');
  const reply = {
    view: 'turn',
    sessionId: 's',
    workspaceId: 'w',
    clientMessageId: 'B',
    turnId: 't',
    status: 'FAILED',
    text: 'failure',
    truncated: false
  };
  for (const other of [
    { clientMessageId: 'C' },
    { sessionId: 'other' },
    { workspaceId: 'foreign' }
  ]) {
    directory.requestNode.mockResolvedValueOnce({ ...reply, ...other });
    await expect(read()).rejects.toThrow('NODE_RESPONSE_INVALID');
  }
  directory.requestNode.mockResolvedValueOnce({ ...reply, raw: 'private' });
  expect(await read()).toEqual(reply);
});
it('distinguishes a lost write receipt from a definite rejection or a failed read', async () => {
  const { service, directory } = fixture();
  const target = { sessionId: 's', workspaceId: 'w', runId: 'r', approvalId: 'a' };
  const pending = {
    ...target,
    view: 'approval',
    expiresAt: Date.now() + 60000,
    details: { command: 'pwd' }
  };
  const decide = () =>
    service.invoke('host', {
      ...source,
      command: { ...target, nodeId: 'n', action: 'approval.decide', decision: 'approve' }
    });
  const lost = new NodeRequestError(
    { error: 'NODE_OFFLINE', message: 'Connection closed.' },
    'relay-1'
  );
  const expired = new NodeRequestError(
    { error: 'APPROVAL_EXPIRED', message: 'The request expired.' },
    'relay-2',
    'node'
  );
  directory.requestNode
    .mockRejectedValueOnce(lost)
    .mockResolvedValueOnce(pending)
    .mockRejectedValueOnce(expired)
    .mockResolvedValueOnce(pending)
    .mockRejectedValueOnce(lost);
  await expect(decide()).rejects.toBe(lost);
  await expect(decide()).rejects.toBe(expired);
  await expect(decide()).rejects.toMatchObject({
    code: 'APPROVAL_DECISION_OUTCOME_UNKNOWN',
    upstreamRequestId: 'relay-1'
  });
  expect(directory.requestNode).toHaveBeenCalledTimes(5);
});
it('reports an unconfirmed write as unknown without resubmitting it', async () => {
  const { service, directory } = fixture();
  const target = { sessionId: 's', workspaceId: 'w', runId: 'r', approvalId: 'a' };
  directory.requestNode
    .mockResolvedValueOnce({
      ...target,
      view: 'approval',
      expiresAt: Date.now() + 60000,
      details: { command: 'pwd' }
    })
    .mockResolvedValueOnce({ approval: { id: 'foreign', status: 'APPROVED' } });
  await expect(
    service.invoke('host', {
      ...source,
      command: { ...target, nodeId: 'n', action: 'approval.decide', decision: 'approve' }
    })
  ).rejects.toThrow('APPROVAL_DECISION_OUTCOME_UNKNOWN');
  expect(directory.requestNode.mock.calls.map((c) => c[1])).toEqual([
    'session.get',
    'run.approval.decide'
  ]);
});
for (const decision of ['approve', 'reject'] as const)
  it(
    'decides an exact pending approval without forwarding it to the chat user: ' + decision,
    async () => {
      const { service, directory } = fixture();
      const target = { sessionId: 's', runId: 'r', approvalId: 'a', workspaceId: 'w' };
      const request = {
        ...source,
        command: { ...target, nodeId: 'node', action: 'approval.decide' as const, decision }
      };
      const status = decision === 'approve' ? 'APPROVED' : 'REJECTED';
      const pending = {
        ...target,
        view: 'approval',
        expiresAt: Date.now() + 10000,
        details: { input: { command: 'pwd' } }
      };
      await expect(service.invoke('host', { ...request, source: 'SCHEDULED' })).rejects.toThrow(
        'RESOURCE_ACCESS_DENIED'
      );
      expect(directory.requestNode).not.toHaveBeenCalled();
      directory.requestNode.mockResolvedValueOnce({ ...pending, runId: 'old' });
      await expect(service.invoke('host', request)).rejects.toThrow(
        'CAPABILITY_VERSION_UNSUPPORTED'
      );
      directory.requestNode
        .mockResolvedValueOnce(pending)
        .mockResolvedValueOnce({ approval: { id: 'a', status, payload: 'not for relay' } });
      expect(await service.invoke('host', request)).toEqual({
        sessionId: 's',
        runId: 'r',
        approvalId: 'a',
        decision: status
      });
      expect(directory.requestNode.mock.calls.map((call) => call[1])).toEqual([
        'session.get',
        'session.get',
        'run.approval.decide'
      ]);
      expect(directory.requestNode.mock.calls[0]![2]).toMatchObject({
        ...target,
        view: 'marctl',
        registeredOnly: true
      });
      expect(directory.requestNode.mock.calls.at(-1)![2]).toMatchObject({
        ...target,
        decision: status
      });
      expect(
        directory.requestNode.mock.calls.filter((c) => c[1] === 'run.approval.decide')
      ).toHaveLength(1);
    }
  );
