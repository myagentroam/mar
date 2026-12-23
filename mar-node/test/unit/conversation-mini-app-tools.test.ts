import { expect, it, vi } from 'vitest';
import { AgentError } from '@myagentroam/agent';
import { randomUUID } from 'node:crypto';
import { createEnvelope, type NodeEnvelope, type MiniAppCommand } from '@myagentroam/protocol';
import { conversationMiniAppTools } from '../../src/runner/mar-agent/conversation-mini-app-tools.js';
import { RunAuthorizationControl } from '../../src/service/run-authorization-control.js';
const ctx = {
  sessionId: 'chat',
  executionId: 'execution',
  mode: 'run' as const,
  signal: new AbortController().signal
};
const appId = randomUUID(),
  snapshotId = randomUUID();
it('rejects supplied authority and incomplete updates, and keeps one ID per creation', async () => {
  const invoke = vi.fn(async (_c: MiniAppCommand, _id: string | undefined) => ({
    appId,
    snapshotId
  }));
  const ext = conversationMiniAppTools('chat', invoke);
  expect(ext.tools![0]!.inputSchema).toMatchObject({
    properties: {
      action: { enum: expect.arrayContaining(['save', 'publish', 'data.set']) },
      files: { type: 'array' }
    }
  });
  const run = (args: unknown, callId = 'call') =>
    ext.executeTool!({ name: 'app', arguments: args, callId }, ctx);
  const save = { action: 'save', files: [{ path: 'index.html', content: 'hello' }] };
  await expect(run({ ...save, userId: 3 })).rejects.toThrow();
  await expect(run({ ...save, appId })).rejects.toThrow();
  await expect(run({ action: 'data.set', appId, key: 'key', value: 1 })).rejects.toThrow();
  expect(invoke).not.toHaveBeenCalled();
  await run(save);
  await run(save);
  await run(save, 'another');
  expect(invoke.mock.calls[0]![1]).toBeTruthy();
  expect(invoke.mock.calls[0]![1]).toEqual(invoke.mock.calls[1]![1]);
  expect(invoke.mock.calls[2]![1]).not.toEqual(invoke.mock.calls[0]![1]);
});
it('keeps preview credentials out of transcript content and public event fields', async () => {
  const ext = conversationMiniAppTools('chat', async () => ({
    snapshotId,
    url: '#preview=private'
  }));
  const result = await ext.executeTool!(
    { name: 'app', arguments: { action: 'preview', appId, snapshotId } },
    ctx
  );
  expect(result.content).not.toContain('private');
  expect(result.eventData).toEqual({ snapshotId });
});
it('negotiates chat commands and never resends an unconfirmed write', async () => {
  const sent: NodeEnvelope[] = [];
  const relay = new RunAuthorizationControl((e) => {
    sent.push(e);
    return true;
  });
  relay.connected();
  expect(relay.supportsMiniApps()).toBe(false);
  relay.setFeatures({ miniApps: { apiVersion: 1 } });
  const request = {
    conversationId: 'chat',
    templateId: 'template',
    userId: 7,
    command: { action: 'publish' as const, appId, snapshotId, expectedPublishedSnapshotId: null }
  };
  const first = relay.invokeMiniAppTool(request, ctx.signal);
  relay.handle(
    createEnvelope(
      'miniApp.tool.call.response',
      { result: { snapshotId } },
      { replyTo: sent[0]!.id }
    )
  );
  await expect(first).resolves.toEqual({ snapshotId });
  const second = relay.invokeMiniAppTool(request, ctx.signal);
  relay.disconnected();
  await expect(second).rejects.toMatchObject({ code: 'APP_OUTCOME_UNKNOWN' });
  expect(relay.supportsMiniApps()).toBe(false);
  expect(sent).toHaveLength(2);
});

it('loads only the requested versioned Help chapter alongside Chat guidance', async () => {
  const ext = conversationMiniAppTools('chat', async () => ({}));
  const guidance = await ext.skills!.find((s) => s.name === 'mini-app-dev')!.load();
  expect(guidance).toContain('mini-app-development.md#start');
  expect(guidance).not.toContain('v-model');
  for (const [id, example] of [
    ['ui', 'v-model'],
    ['store', 'ifRevision'],
    ['chat', 'agent.subscribe']
  ] as const) {
    const text = await ext.skills!.find((s) => s.name === 'mini-app-' + id)!.load();
    expect(text).toContain(example);
  }
});

it('keeps only typed conflict details and the correlated request ID', async () => {
  const sent: NodeEnvelope[] = [];
  const relay = new RunAuthorizationControl((e) => {
    sent.push(e);
    return true;
  });
  relay.connected();
  relay.setFeatures({ miniApps: { apiVersion: 1 } });
  for (const [code, parameters, expected] of [
    ['REVISION_CONFLICT', { currentRevision: '7' }, { currentRevision: 7 }],
    [
      'APP_CONFLICT',
      { draftSnapshotId: snapshotId, publishedSnapshotId: '' },
      { draftSnapshotId: snapshotId, publishedSnapshotId: null }
    ],
    [
      'APP_CONFLICT',
      { draftSnapshotId: snapshotId, publishedSnapshotId: appId },
      { draftSnapshotId: snapshotId, publishedSnapshotId: appId }
    ]
  ] as const) {
    const pending = relay.invokeMiniAppTool(
      { conversationId: 'chat', userId: 1, templateId: 'template', command: { action: 'list' } },
      ctx.signal
    );
    const requestId = sent.at(-1)!.id;
    relay.handle(
      createEnvelope(
        'miniApp.tool.call.response',
        { error: { code, message: 'Conflict', parameters: { ...parameters, private: 'hidden' } } },
        { replyTo: requestId }
      )
    );
    const failure = await pending.catch((e) => e);
    expect(failure.code).toBe(code);
    expect(failure.details).toEqual({ ...expected, requestId });
    const ext = conversationMiniAppTools('chat', async () => {
      throw failure;
    });
    const projected = await ext.executeTool!(
      { name: 'app', arguments: { action: 'list' } },
      ctx
    ).catch((e) => e);
    expect(projected.code).toBe(code);
    expect(projected.publicToolData).toEqual(expected);
    expect(projected.details.requestId).toBe(requestId);
  }
});

it('does not publish unrelated, malformed or private conflict fields', async () => {
  for (const [code, details, expected] of [
    ['APP_CONFLICT', { currentRevision: 2 }, undefined],
    ['OTHER', { currentRevision: 2 }, undefined],
    ['REVISION_CONFLICT', { currentRevision: 'private' }, undefined],
    [
      'REVISION_CONFLICT',
      { currentRevision: 0, private: 'hidden', draftSnapshotId: snapshotId },
      { currentRevision: 0 }
    ]
  ] as const) {
    const ext = conversationMiniAppTools('chat', async () => {
      throw new AgentError(code, 'Failed', { details });
    });
    const failure = await ext.executeTool!(
      { name: 'app', arguments: { action: 'list' } },
      ctx
    ).catch((e) => e);
    expect(failure.code).toBe(code);
    expect(failure.publicToolData).toEqual(expected);
  }
});
