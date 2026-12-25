import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cleanupConversationRuntimeFixtures,
  createConversation,
  createRequest,
  draft,
  conversationHistoryPage,
  modelOne,
  modelOneAlternative,
  modelTwo,
  runtimeFixture
} from './support/conversation-runtime-fixture.js';

afterEach(cleanupConversationRuntimeFixtures);

describe('Hosted conversation model purpose', () => {
  it('recovers a revoked preference on implicit send without requiring a snapshot refresh', async () => {
    const fixture = await runtimeFixture();
    const conversation = await createConversation(fixture);
    const send = fixture.service.operations()['conversation.runtime.message']!;
    const request = {
      conversationId: conversation.id,
      prompt: 'Continue.',
      attachmentIds: [],
      __requestUserId: 7,
      __marAgentModels: [modelTwo]
    };
    await expect(
      send({ ...request, clientMessageId: 'explicit-revoked', modelId: modelOne.id })
    ).rejects.toThrow('CONVERSATION_MODEL_NOT_AVAILABLE');
    expect(fixture.runtime.startRun).not.toHaveBeenCalled();

    await send({ ...request, clientMessageId: 'implicit-recovery' });
    expect(fixture.runtime.startRun).toHaveBeenCalledWith(
      expect.objectContaining({ modelId: modelTwo.id })
    );
    expect(fixture.store.requireConversation(7, conversation.id).modelId).toBe(modelTwo.id);
  });

  it('switches between personal and granted organization models outside the template', async () => {
    const fixture = await runtimeFixture();
    const conversation = await createConversation(fixture);
    const operations = fixture.service.operations();
    const own = { ...modelTwo, hostedPersonal: true as const };
    const request = {
      conversationId: conversation.id,
      __requestUserId: 7,
      __marAgentModels: [modelOne, own, modelOneAlternative]
    };
    await expect(
      operations['conversation.runtime.config.update']!({ ...request, modelId: modelTwo.id })
    ).resolves.toMatchObject({ conversation: { modelId: modelTwo.id } });
    // Revocation must fail an explicit switch without replacing the saved personal model.
    await expect(
      operations['conversation.runtime.config.update']!({
        ...request,
        __marAgentModels: [modelOne, own],
        modelId: modelOneAlternative.id
      })
    ).rejects.toThrow('CONVERSATION_MODEL_NOT_AVAILABLE');
    await expect(operations['conversation.runtime.get']!(request)).resolves.toMatchObject({
      conversation: { modelId: modelTwo.id },
      models: [
        { id: modelOne.id },
        { id: modelTwo.id, hostedPersonal: true },
        { id: modelOneAlternative.id }
      ]
    });
    await operations['conversation.runtime.message']!({
      ...request,
      clientMessageId: 'use-personal',
      prompt: 'Continue.',
      attachmentIds: []
    });
    expect(fixture.runtime.startRun).toHaveBeenCalledWith(
      expect.objectContaining({
        modelId: modelTwo.id,
        models: [
          expect.objectContaining({ id: modelOne.id }),
          expect.objectContaining({ id: modelTwo.id }),
          expect.objectContaining({ id: modelOneAlternative.id })
        ]
      })
    );
    fixture.pendingRuns[0]!.complete({ status: 'SUCCEEDED', completedAt: 3000 });
    await vi.waitFor(() =>
      expect(fixture.service.isConversationInUse(conversation.id)).toBe(false)
    );
    await expect(
      operations['conversation.runtime.config.update']!({
        ...request,
        modelId: modelOneAlternative.id
      })
    ).resolves.toMatchObject({ conversation: { modelId: modelOneAlternative.id } });
    await operations['conversation.runtime.message']!({
      ...request,
      clientMessageId: 'use-grant',
      prompt: 'Continue.',
      attachmentIds: []
    });
    expect(fixture.runtime.startRun).toHaveBeenLastCalledWith(
      expect.objectContaining({ modelId: modelOneAlternative.id })
    );
  });

  it('uses catalog order over legacy preferences only for implicit creation when the default becomes auxiliary', async () => {
    const fixture = await runtimeFixture({
      versionDraft: {
        ...draft,
        allowedModels: [
          ...draft.allowedModels,
          { modelId: modelTwo.id, name: modelTwo.name },
          { modelId: modelOneAlternative.id, name: modelOneAlternative.name }
        ]
      }
    });
    const catalog = [modelOneAlternative, { ...modelOne, conversationModel: false }, modelTwo];
    const request = createRequest(catalog);
    const operations = fixture.service.operations();
    await expect(
      operations['conversation.runtime.model-options']!({
        templateId: request.templateId,
        __template: request.__template,
        __requestUserId: request.__requestUserId,
        __marAgentModels: catalog
      })
    ).resolves.toMatchObject({ defaultModelId: modelOneAlternative.id });
    await expect(
      operations['conversation.runtime.create']!({ ...request, modelId: modelOne.id })
    ).rejects.toThrow('CONVERSATION_MODEL_NOT_AVAILABLE');
    expect(fixture.runtime.createSession).not.toHaveBeenCalled();
    const conversation = await createConversation(fixture, catalog);
    expect(conversation.modelId).toBe(modelOneAlternative.id);
    expect(fixture.runtime.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        defaultModelId: modelOneAlternative.id,
        models: expect.arrayContaining([
          expect.objectContaining({ id: modelOne.id, conversationModel: false })
        ])
      })
    );
  });

  it('filters Composer choices and default selection without removing auxiliary runtime models', async () => {
    const auxiliary = { ...modelOne, id: 'auxiliary', conversationModel: false };
    const fixture = await runtimeFixture({
      versionDraft: {
        ...draft,
        allowedModels: [...draft.allowedModels, { modelId: auxiliary.id, name: 'Auxiliary' }]
      }
    });
    const catalog = [auxiliary, modelOne];
    const conversation = await createConversation(fixture, catalog);
    expect(conversation.modelId).toBe(modelOne.id);
    expect(fixture.runtime.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        defaultModelId: modelOne.id,
        models: [
          expect.objectContaining({ id: 'auxiliary', conversationModel: false }),
          expect.objectContaining({ id: modelOne.id })
        ]
      })
    );
    const snapshot = (await fixture.service.operations()['conversation.runtime.get']!({
      conversationId: conversation.id,
      __requestUserId: 7,
      __marAgentModels: catalog
    })) as { models: { id: string }[] };
    expect(snapshot.models.map(({ id }) => id)).toEqual([modelOne.id]);
    await expect(
      fixture.service.operations()['conversation.runtime.message']!({
        conversationId: conversation.id,
        clientMessageId: 'invalid-auxiliary',
        prompt: 'Do not use the auxiliary model.',
        attachmentIds: [],
        modelId: auxiliary.id,
        __requestUserId: 7,
        __marAgentModels: catalog
      })
    ).rejects.toThrow('CONVERSATION_MODEL_NOT_AVAILABLE');
    expect(fixture.runtime.startRun).not.toHaveBeenCalled();
  });

  it('keeps history readable after purpose changes and requires an explicit replacement model', async () => {
    const fixture = await runtimeFixture({
      versionDraft: {
        ...draft,
        allowedModels: [
          ...draft.allowedModels,
          { modelId: modelOneAlternative.id, name: modelOneAlternative.name }
        ]
      }
    });
    const conversation = await createConversation(fixture);
    const catalog = [{ ...modelOne, conversationModel: false }, modelOneAlternative];
    const turn = {
      id: 'existing-turn',
      sessionId: 'session-1',
      runId: 'existing-run',
      userItemId: 'existing-turn:user',
      status: 'SUCCEEDED',
      model: modelOne.id,
      effort: null,
      access: 'full-access',
      items: [],
      startedAt: 1000,
      completedAt: 1100
    };
    fixture.runtime.history.mockResolvedValueOnce(conversationHistoryPage([turn], 'older-turns'));
    const snapshot = (await fixture.service.operations()['conversation.runtime.get']!({
      conversationId: conversation.id,
      __requestUserId: 7,
      __marAgentModels: catalog
    })) as {
      conversation: { modelId: string };
      models: { id: string }[];
      turns: unknown[];
      historyNextCursor: string | null;
    };
    expect(snapshot.conversation.modelId).toBe(modelOne.id);
    expect(snapshot.models.map(({ id }) => id)).toEqual([modelOneAlternative.id]);
    expect(snapshot.turns).toEqual([turn]);
    expect(snapshot.historyNextCursor).toBe('older-turns');
    const message = {
      conversationId: conversation.id,
      clientMessageId: 'purpose-change',
      prompt: 'Continue.',
      attachmentIds: [],
      __requestUserId: 7,
      __marAgentModels: catalog
    };
    await expect(
      fixture.service.operations()['conversation.runtime.message']!(message)
    ).rejects.toThrow('CONVERSATION_MODEL_NOT_AVAILABLE');
    expect(fixture.runtime.startRun).not.toHaveBeenCalled();
    await fixture.service.operations()['conversation.runtime.message']!({
      ...message,
      clientMessageId: 'selected-replacement',
      modelId: modelOneAlternative.id
    });
    expect(fixture.runtime.startRun).toHaveBeenCalledWith(
      expect.objectContaining({ modelId: modelOneAlternative.id })
    );
  });
});
