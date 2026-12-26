import { afterEach, expect, it, vi } from 'vitest';
import { createAgentWithAdapter } from '../../mar-agent/dist/sdk/agent.js';
import type { ModelEvent } from '../../mar-agent/dist/model/contracts.js';
import { MarAgentConversationRuntime } from '../../mar-node/src/runner/mar-agent/conversation-runtime.js';
import { projectPreparedExecution } from '../../mar-node/src/service/node-prepared-execution.js';
import {
  conversationTurnSchema,
  marAgentStoredModelConfigurationSchema
} from '../../packages/protocol/src/index.js';
import { prepareConversationRuntimeResources } from '../../packages/server-core/src/conversation-context.js';
import { MarAgentRuntimeModelService } from '../../packages/server-core/src/mar-agent-runtime-model-service.js';
import {
  cleanupConversationRuntimeFixtures,
  createConversation,
  draft,
  modelOne,
  modelTwo,
  runtimeFixture
} from './support/conversation-runtime-fixture.js';

afterEach(cleanupConversationRuntimeFixtures);

it('keeps a streaming hosted final across independently scoped steer and catalog replay', async () => {
  const f = await runtimeFixture({
    versionDraft: {
      ...draft,
      allowedModels: [...draft.allowedModels, { modelId: modelTwo.id, name: modelTwo.name }]
    }
  });
  let authorized = true;
  const server = new MarAgentRuntimeModelService({
    models: {
      storedConfigurationsForUser: vi.fn(async () => {
        const { useResourceUrl: _runtimeOnly, ...model } = authorized ? modelOne : modelTwo;
        return [
          marAgentStoredModelConfigurationSchema.parse({
            ...model,
            credential: { type: 'INLINE_API_KEY', value: 'test' }
          })
        ];
      })
    },
    tickets: { issue: vi.fn() },
    capability: () => undefined
  });
  const prefix =
    'Preview\n```ui/tsx\nexport default function App(){return <button>Star</button>}\n```';
  const first = prefix + '\nReady.';
  const streams = [prefix, 'Updat'].map((delta) => ({
    delta,
    started: Promise.withResolvers<void>(),
    release: Promise.withResolvers<void>()
  }));
  const rounds: string[][] = [];
  const runtime = new MarAgentConversationRuntime({
    generateTitle: async () => undefined,
    createAgent: (options) =>
      createAgentWithAdapter(options, (configuration) => ({
        configuration,
        async *start(request, signal): AsyncIterable<ModelEvent> {
          rounds.push(request.messages.map((m) => m.content));
          // A provider may repeat its response-local ID after the steer.
          const itemId = 'text';
          const stream = streams[rounds.length - 1]!;
          yield { type: 'text.delta', phase: 'final_answer', itemId, delta: stream.delta };
          stream.started.resolve();
          await Promise.race([
            stream.release.promise,
            new Promise<void>((resolve) =>
              signal.addEventListener('abort', () => resolve(), { once: true })
            )
          ]);
          signal.throwIfAborted();
          yield {
            type: 'text.completed',
            phase: 'final_answer',
            itemId,
            text: rounds.length === 1 ? first : 'Updated.'
          };
          yield { type: 'completed', reason: 'completed' };
        }
      }))
  });
  f.runtime.createSession.mockImplementation((input) => runtime.createSession(input));
  f.runtime.startRun.mockImplementation((input) => runtime.startRun(input));
  try {
    const { id: conversationId } = await createConversation(f);
    const scopes: string[] = [];
    const send = async (
      clientMessageId: string,
      steer = false,
      reasoningEffort: string | null = 'high'
    ) => {
      const prepared = await server.prepare({
        userId: 7,
        nodeId: 'node-1',
        workspaceId: 'workspace-1',
        scene: 'HOSTED',
        conversationId
      });
      scopes.push(prepared.runtimeScopeId);
      const operation = 'conversation.runtime.message';
      return f.service.operations()[operation]!(
        projectPreparedExecution(
          operation,
          {
            __requestUserId: 7,
            conversationId,
            clientMessageId,
            prompt: clientMessageId,
            attachmentIds: [],
            ...(reasoningEffort === null ? {} : { modelId: modelOne.id, reasoningEffort }),
            ...(steer ? { deliveryIntent: 'REPLACE_CURRENT' } : {})
          },
          prepareConversationRuntimeResources({ ...prepared, modelCatalog: prepared.models }),
          undefined
        )
      );
    };
    await send('initial');
    const handle = await f.runtime.startRun.mock.results[0]!.value;
    const input = f.runtime.startRun.mock.calls[0]![0];
    const messages = async () =>
      (await runtime.history(input)).turns.flatMap((turn) =>
        conversationTurnSchema
          .parse(turn)
          .items.filter((item) => item.kind === 'assistant_message' || item.kind === 'user_message')
          .map((item) => item.payload.text)
      );
    const waitForStream = async (index: number, expected: string[]) => {
      await Promise.race([
        streams[index]!.started.promise,
        handle.completion.then(() => {
          throw new Error('Run ended before streaming');
        })
      ]);
      await vi.waitFor(async () => expect(await messages()).toEqual(expected));
    };
    await waitForStream(0, ['initial', prefix]);
    authorized = false;
    await expect(send('removed-model', true)).rejects.toThrow('CONVERSATION_MODEL_NOT_AVAILABLE');
    // Snapshot refresh can move the saved preference, not the running provider.
    await expect(
      f.service.operations()['conversation.runtime.get']!({
        __requestUserId: 7,
        conversationId,
        __marAgentModels: [modelTwo]
      })
    ).resolves.toMatchObject({ conversation: { modelId: modelTwo.id } });
    await expect(send('implicit-model', true, null)).rejects.toThrow(
      'CONVERSATION_MODEL_NOT_AVAILABLE'
    );
    authorized = true;
    await expect(send('invalid-effort', true, 'low')).rejects.toThrow('CONVERSATION_INPUT_INVALID');
    expect(await messages()).toEqual(['initial', prefix]);
    const result = await send('change-direction', true);
    expect(input.runtimeScopeId).toBe(scopes[0]);
    expect(scopes[0]).not.toBe(scopes.at(-1));
    expect(result).toMatchObject({ run: { id: handle.run.id } });
    expect(f.runtime.startRun).toHaveBeenCalledOnce();
    expect(rounds).toHaveLength(1);
    expect(await messages()).toEqual(['initial', prefix, 'change-direction']);
    streams[0]!.release.resolve();
    await waitForStream(1, ['initial', first, 'change-direction', 'Updat']);
    streams[1]!.release.resolve();
    await expect(handle.completion).resolves.toMatchObject({ status: 'SUCCEEDED' });
    expect(rounds[1]).toContain(first);
    expect(rounds[1]).toContainEqual(expect.stringContaining('change-direction'));
    expect(await messages()).toEqual(['initial', first, 'change-direction', 'Updated.']);
  } finally {
    for (const stream of streams) stream.release.resolve();
    await f.service.dispose();
    await runtime.dispose();
    f.database.close();
  }
});
