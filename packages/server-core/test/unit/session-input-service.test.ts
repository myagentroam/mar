import { serializeComposerTag } from '@myagentroam/protocol';
import { describe, expect, it, vi } from 'vitest';
import { SessionInputService } from '../../src/session-input-service.js';
import { NodeRequestAdmissionError, NodeRequestError } from '../../src/node-request-error.js';
import { MarAgentRuntimeModelService } from '../../src/mar-agent-runtime-model-service.js';
import { marAgentStoredModelConfigurationSchema, publicErrorMessage } from '@myagentroam/protocol';
import type {
  MarctlServerUrlForNode,
  MarctlUserCredentials
} from '../../src/marctl-user-credentials.js';

function fixture(
  overrides: {
    readonly publicOrigin?: string;
    readonly marctlServerUrlForNode?: MarctlServerUrlForNode;
    readonly userCredentials?: MarctlUserCredentials;
    readonly intelligentUiEnabled?: (userId: number) => Promise<boolean>;
  } = {}
) {
  const requestNode = vi.fn().mockResolvedValue({
    accepted: true,
    auditReceipt: { sessionId: 'new-session', inputMode: 'NEW_SESSION' }
  });
  const resolve = vi.fn().mockResolvedValue({ TOKEN: 'private', MAR_USERNAME: 'forged' });
  const prepare = vi.fn().mockResolvedValue({ runtimeScopeId: 'scope', models: [] });
  const recordSharedConversation = vi.fn().mockResolvedValue(undefined);
  const service = new SessionInputService({
    nodeControl: { requestNode },
    secrets: { resolve },
    publicOrigin: overrides.publicOrigin,
    ...(overrides.marctlServerUrlForNode === undefined
      ? {}
      : { marctlServerUrlForNode: overrides.marctlServerUrlForNode }),
    ...(overrides.userCredentials === undefined
      ? {}
      : { userCredentials: overrides.userCredentials }),
    marAgentRuntimeModels: { prepare },
    ...(overrides.intelligentUiEnabled === undefined
      ? {}
      : { intelligentUiEnabled: overrides.intelligentUiEnabled }),
    audits: { recordSharedConversation }
  });
  const context = {
    nodeId: 'node',
    workspaceId: 'workspace',
    user: { userId: 7, username: 'alice', sessionHash: 'fingerprint' }
  };
  return {
    service,
    context,
    requestNode,
    resolve,
    prepare,
    recordSharedConversation
  };
}

describe('SessionInputService execution entry', () => {
  it('checks the receipt after resource preparation and preserves transient lookup failures', async () => {
    let bound = true;
    const f = fixture({
      intelligentUiEnabled: async () => {
        bound = false;
        return true;
      }
    });
    const valid = vi.fn(async () => bound);
    const send = () =>
      f.service.submitMessage(
        { ...f.context, sessionId: 'source' },
        { content: 'receipt', clientMessageId: 'watch', deliveryIntent: 'QUEUE' },
        { receiptValid: valid }
      );
    await expect(send()).rejects.toThrow('RESOURCE_ACCESS_DENIED');
    valid.mockRejectedValueOnce(new Error('ECONNRESET'));
    await expect(send()).rejects.toThrow('ECONNRESET');
    expect(f.requestNode).not.toHaveBeenCalled();
    valid.mockResolvedValueOnce(true);
    await expect(send()).resolves.toMatchObject({ accepted: true });
    expect(f.requestNode).toHaveBeenCalledTimes(1);
    expect(valid).toHaveBeenCalledTimes(3);
  });
  it('does not snapshot temporary values in queued session messages', async () => {
    const { service, context, requestNode } = fixture();
    const item = { name: 'TEST_KEY', temporaryId: '878642b7-170f-4b96-85a8-80ed3f7f53d3' };
    const content = serializeComposerTag('mar_references', {
      references: [{ type: 'secret', name: item.name, temporaryId: item.temporaryId }]
    });
    await service.startSession(context, {
      content,
      runner: 'codex',
      cwd: '/fixture',
      clientMessageId: 'first'
    });
    await service.submitMessage(
      { ...context, sessionId: 'session' },
      { content, clientMessageId: 'next' }
    );
    expect(requestNode).toHaveBeenCalledTimes(2);
    for (const call of requestNode.mock.calls) {
      expect(JSON.stringify(call[2])).not.toContain('private-fixture');
      expect(call[3].preparedExecution).not.toHaveProperty('temporarySecrets');
      expect(call[3].preparedExecution.environment).not.toHaveProperty(item.name);
    }
  });
  it('takes an account snapshot on new and resumed Workspace inputs, without touching their content', async () => {
    const enabled = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const f = fixture({ intelligentUiEnabled: enabled });
    await f.service.startSession(f.context, {
      content: 'original',
      runner: 'codex',
      cwd: '/fixture',
      clientMessageId: 'start'
    });
    await f.service.submitMessage(
      { ...f.context, sessionId: 'session' },
      { content: 'follow-up', clientMessageId: 'message' }
    );
    expect(enabled.mock.calls).toEqual([[7], [7]]);
    expect(f.requestNode).toHaveBeenNthCalledWith(
      1,
      'node',
      'session.start',
      expect.objectContaining({ content: 'original' }),
      expect.objectContaining({
        preparedExecution: expect.objectContaining({ dispatchHints: { intelligentUi: true } })
      }),
      undefined
    );
    expect(f.requestNode).toHaveBeenNthCalledWith(
      2,
      'node',
      'session.message',
      expect.objectContaining({ content: 'follow-up' }),
      expect.objectContaining({
        preparedExecution: expect.objectContaining({ dispatchHints: { intelligentUi: false } })
      }),
      undefined
    );
  });

  it.each(['start', 'message'] as const)(
    'distinguishes a lost %s receipt from a pre-dispatch or Node rejection',
    async (entry) => {
      const f = fixture();
      const message = { clientMessageId: 'message', content: 'hello' };
      const submit = () =>
        entry === 'start'
          ? f.service.startSession(f.context, { ...message, runner: 'mar-agent', cwd: '/fixture' })
          : f.service.submitMessage({ ...f.context, sessionId: 'session' }, message);
      const offline = new NodeRequestAdmissionError('NODE_OFFLINE');
      const rejected = new NodeRequestError(
        { error: 'MESSAGE_SEND_CANCELLED', message: publicErrorMessage('MESSAGE_SEND_CANCELLED') },
        'declined',
        'node'
      );
      const timeout = new NodeRequestError(
        { error: 'NODE_REQUEST_TIMEOUT', message: publicErrorMessage('NODE_REQUEST_TIMEOUT') },
        'timeout'
      );
      for (const error of [offline, rejected, timeout]) {
        f.requestNode.mockRejectedValueOnce(error);
        await expect(submit()).rejects.toBe(error);
      }
      f.requestNode.mockRejectedValueOnce(
        new NodeRequestError({ error: 'NODE_OFFLINE', message: 'The Node is offline.' }, 'lost')
      );
      await expect(submit()).rejects.toMatchObject({
        code: 'MESSAGE_INPUT_NOT_CONFIRMED',
        upstreamRequestId: 'lost',
        publicDetails: 'The Node is offline.'
      });
      expect(f.recordSharedConversation).toHaveBeenLastCalledWith(
        expect.objectContaining({ errorCode: 'MESSAGE_INPUT_NOT_CONFIRMED', result: 'FAILED' })
      );
    }
  );

  it.each(['compact', 'plan'])(
    'prepares the %s command and regular messages without the retired capability',
    async (commandId) => {
      const model = marAgentStoredModelConfigurationSchema.parse({
        id: 'main',
        name: 'Main',
        protocol: 'OPENAI_RESPONSES',
        baseUrl: 'https://example.test/v1',
        modelId: 'model',
        contextWindowTokens: 10000,
        maxOutputTokens: 1000,
        inputCapabilities: ['TEXT'],
        outputCapabilities: ['TEXT'],
        reasoningEfforts: [],
        hostedWebSearch: false,
        enabled: true,
        contextGcMode: 'auto',
        credential: { type: 'INLINE_API_KEY', value: 'fixture' }
      });
      const runtimeModels = new MarAgentRuntimeModelService({
        models: { storedConfigurationsForUser: vi.fn(async () => [model]) },
        tickets: { issue: vi.fn() },
        capability: () => ({
          apiVersion: 1,
          websocket: true,
          httpVersions: ['1.1']
        })
      });
      const requestNode = vi.fn().mockResolvedValue({ accepted: true });
      const service = new SessionInputService({
        nodeControl: { requestNode },
        secrets: { resolve: vi.fn(async () => ({})) },
        publicOrigin: undefined,
        marAgentRuntimeModels: runtimeModels
      });
      const context = {
        nodeId: 'legacy',
        workspaceId: 'workspace',
        sessionId: 'session',
        user: { userId: 7, sessionHash: 'fingerprint' }
      };
      await expect(
        service.executeCommand(context, { commandId, input: '/' + commandId, modelId: 'main' })
      ).resolves.toEqual({ accepted: true });
      expect(requestNode).toHaveBeenCalledWith(
        'legacy',
        'session.command.execute',
        expect.objectContaining({ commandId }),
        expect.objectContaining({
          preparedExecution: expect.objectContaining({
            model: expect.objectContaining({ selected: expect.objectContaining({ id: 'main' }) })
          })
        }),
        undefined
      );
      expect(requestNode.mock.calls[0]?.[3].preparedExecution?.model?.selected).not.toHaveProperty(
        'smartCompactEnabled'
      );
      requestNode.mockClear();
      const message = {
        modelId: 'main',
        clientMessageId: 'message',
        content: 'continue'
      };
      await expect(service.submitMessage(context, message)).resolves.toEqual({ accepted: true });
      const prepared = requestNode.mock.calls[0]?.[3].preparedExecution?.model;
      expect(prepared?.selected).toMatchObject({ id: 'main' });
      expect(prepared?.selected).not.toHaveProperty('smartCompactEnabled');
    }
  );

  it('starts with Auto and a new runtime scope in one request without exposing secrets', async () => {
    const f = fixture();
    const result = await f.service.startSession(
      f.context,
      {
        runner: 'mar-agent',
        cwd: '/fixture',
        content: 'hello',
        clientMessageId: 'message',
        modelId: 'selected',
        access: 'auto',
        customTitle: 'CLI title',
        parentSessionId: 'parent'
      },
      { marctlOrigin: { sessionId: 'source', name: 'Source' }, suppressNotifications: true }
    );
    expect(f.prepare).toHaveBeenCalledWith({
      userId: 7,
      nodeId: 'node',
      workspaceId: 'workspace',
      selectedModelId: 'selected'
    });
    expect(f.requestNode).toHaveBeenCalledExactlyOnceWith(
      'node',
      'session.start',
      expect.objectContaining({
        customTitle: 'CLI title',
        parentSessionId: 'parent',
        modelId: 'selected',
        access: 'auto',
        __marctlOrigin: { sessionId: 'source', name: 'Source' },
        __suppressNotifications: true
      }),
      {
        userId: 7,
        sessionHash: 'fingerprint',
        workspaceId: 'workspace',
        preparedExecution: expect.objectContaining({
          environment: { TOKEN: 'private', MAR_USERNAME: 'alice' },
          model: expect.objectContaining({ runtimeScopeId: 'scope' })
        })
      },
      undefined
    );
    expect(f.requestNode.mock.calls[0]?.[2]).not.toHaveProperty('secretEnvironment');
    expect(f.requestNode.mock.calls[0]?.[2]).not.toHaveProperty('marAgentRuntimeScopeId');
    expect(result).not.toHaveProperty('secretEnvironment');
    await vi.waitFor(() => expect(f.recordSharedConversation).toHaveBeenCalledTimes(1));
  });

  it('preserves a non-MAR start model without preparing MAR credentials', async () => {
    const f = fixture();
    await f.service.startSession(f.context, {
      runner: 'codex',
      cwd: '/fixture',
      content: 'hello',
      clientMessageId: 'message',
      modelId: 'codex-model'
    });
    expect(f.prepare).not.toHaveBeenCalled();
    expect(f.requestNode.mock.calls[0]?.[2]).toMatchObject({ modelId: 'codex-model' });
  });

  it('uses a managed Node URL only for its exact node identity', async () => {
    const publicOrigin = 'https://public.invalid';
    const localServerUrl = 'http://127.0.0.1:5190';
    const environment = vi.fn(async (_user: unknown, serverUrl?: string) => ({
      MAR_CTL_SERVER_URL: serverUrl ?? ''
    }));
    const f = fixture({
      publicOrigin,
      marctlServerUrlForNode: (nodeId) => (nodeId === 'managed-node' ? localServerUrl : undefined),
      userCredentials: { environment } as unknown as MarctlUserCredentials
    });

    for (const [nodeId, expectedServerUrl] of [
      ['managed-node', localServerUrl],
      ['remote-node', publicOrigin]
    ] as const) {
      await f.service.startSession(
        { ...f.context, nodeId },
        {
          runner: 'codex',
          cwd: '/fixture',
          content: 'hello',
          clientMessageId: `message-${nodeId}`
        }
      );

      const call = f.requestNode.mock.calls.at(-1);
      expect(call?.[0]).toBe(nodeId);
      expect(call?.[2]).not.toHaveProperty('secretEnvironment');
      expect(call?.[3]).toMatchObject({
        userId: 7,
        sessionHash: 'fingerprint',
        workspaceId: 'workspace',
        preparedExecution: { environment: { MAR_CTL_SERVER_URL: expectedServerUrl } }
      });
    }
  });

  it('audits preparation failure once and never dispatches the execution', async () => {
    const f = fixture();
    f.resolve.mockRejectedValue(new Error('RESOURCE_ACCESS_DENIED'));
    await expect(
      f.service.startSession(f.context, {
        runner: 'codex',
        cwd: '/fixture',
        content: 'private input',
        clientMessageId: 'message'
      })
    ).rejects.toThrow('RESOURCE_ACCESS_DENIED');
    expect(f.requestNode).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(f.recordSharedConversation).toHaveBeenCalledTimes(1));
    expect(f.recordSharedConversation.mock.calls[0]?.[0]).toMatchObject({
      eventType: 'shared_conversation_input_rejected',
      receipt: { inputMode: 'NEW_SESSION' }
    });
    expect(f.recordSharedConversation.mock.calls[0]?.[0]).not.toHaveProperty('userMessage');
  });

  it('retains optional Workspace command scope and keeps interruption lightweight', async () => {
    const f = fixture();
    const target = { nodeId: f.context.nodeId, sessionId: 'session', user: f.context.user };
    await f.service.executeCommand(target, { commandId: 'compact', input: '/compact' });
    expect(f.resolve).toHaveBeenCalledWith(7, 'node', undefined);
    expect(f.requestNode.mock.calls[0]?.[2]).toEqual({
      sessionId: 'session',
      commandId: 'compact',
      input: '/compact'
    });
    expect(f.requestNode.mock.calls[0]?.[3]).toMatchObject({
      preparedExecution: { environment: { TOKEN: 'private', MAR_USERNAME: 'alice' } }
    });
    f.resolve.mockClear();
    await f.service.interrupt(target);
    expect(f.resolve).not.toHaveBeenCalled();
    expect(f.prepare).not.toHaveBeenCalled();
    expect(f.recordSharedConversation).not.toHaveBeenCalled();
    expect(f.requestNode.mock.calls[1]?.[2]).toEqual({ sessionId: 'session' });
  });

  it('uses the target Session for message model scope and contains audit write failures', async () => {
    const f = fixture();
    f.recordSharedConversation.mockRejectedValue(new Error('AUDIT_UNAVAILABLE'));
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await expect(
        f.service.submitMessage(
          { ...f.context, sessionId: 'target' },
          { clientMessageId: 'message', content: 'hello', modelId: 'selected' }
        )
      ).resolves.toMatchObject({ accepted: true });
      expect(f.prepare).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'target' }));
      await vi.waitFor(() => expect(warning).toHaveBeenCalledWith('AUDIT_WRITE_FAILED'));
      expect(f.requestNode).toHaveBeenCalledTimes(1);
    } finally {
      warning.mockRestore();
    }
  });
});
