import {
  type ControlledSubscription,
  waitForAbort,
  releaseTerminal,
  commandHost,
  envelope
} from './support/opencode-runner-fixture.js';
import { executionActivity } from './support/execution-activity.js';
import { describe, expect, it, vi } from 'vitest';
import { serializeComposerTag } from '../../../packages/protocol/src/index.js';
import type { NodeAgentSession } from '../../src/database.js';
import type { OpenCodeServerClient } from '../../src/runner/opencode/opencode-server.js';
import { OpenCodeRunner } from '../../src/runner/opencode-runner.js';
import { OpenCodeManagedRunController } from '../../src/runner/opencode/managed-run-controller.js';

function createControlledSubscriptions() {
  const attempts: ControlledSubscription[] = [];
  const subscribe = vi.fn(
    (_cwd: string, signal: AbortSignal, event: (value: unknown) => void, ready: () => void) =>
      new Promise<void>((resolve, reject) => {
        let settled = false;
        const end = (error?: unknown) => {
          if (settled) return;
          settled = true;
          if (error === undefined) resolve();
          else reject(error);
        };
        attempts.push({ event, ready, end });
        void waitForAbort(signal).then(() => end());
      })
  );
  return { attempts, subscribe };
}
function recoveredAssistantMessage(created: number, text = 'Recovered output') {
  return [
    {
      info: {
        id: 'recovered-assistant',
        sessionID: 'native-1',
        role: 'assistant',
        parentID: 'user-recovered',
        modelID: 'model-1',
        providerID: 'provider-1',
        time: { created }
      },
      parts: [
        {
          id: 'recovered-part',
          messageID: 'recovered-assistant',
          sessionID: 'native-1',
          type: 'text',
          text,
          time: { start: created, end: created + 1 }
        },
        {
          id: 'recovered-step',
          messageID: 'recovered-assistant',
          sessionID: 'native-1',
          type: 'step-finish',
          tokens: { input: 10, output: 2 }
        }
      ]
    }
  ];
}
function host(active: Set<string>, events: string[]) {
  return {
    ...commandHost(),
    intercepted: () => false,
    ...executionActivity(active),
    parseAttachments: () => [],
    persistAttachments: async () => [],
    emit: (runId: string, type: string, _payload: unknown, status?: string) => {
      events.push(type);
      if (
        status === 'SUCCEEDED' ||
        status === 'FAILED' ||
        status === 'CANCELLED' ||
        status === 'INTERRUPTED'
      )
        active.delete(runId);
    },
    emitItem: () => undefined,
    adopt: () => undefined,
    promote: () => undefined,
    rememberNative: () => undefined,
    send: () => undefined,
    createApproval: () => undefined,
    publishApproval: () => undefined,
    expireApproval: () => undefined
  };
}

describe('OpenCode Runner', () => {
  it('ignores idle before subscription setup and completes the Run with official idle after the prompt', async () => {
    const events: { readonly type: string; readonly status?: string }[] = [];
    const items: unknown[] = [];
    const fakeClient = {
      configureEnvironment: vi.fn(),
      createSession: vi.fn(async () => ({ id: 'native-1' })),
      subscribe: vi.fn(
        async (
          _cwd: string,
          signal: AbortSignal,
          event: (value: unknown) => void,
          ready: () => void
        ) => {
          event({ type: 'session.idle', properties: { sessionID: 'native-1' } });
          ready();
          await waitForAbort(signal);
        }
      ),
      prompt: vi.fn(async () => undefined),
      abort: vi.fn(async () => undefined),
      stop: vi.fn(async () => undefined)
    } as unknown as OpenCodeServerClient;
    const runner = new OpenCodeRunner(fakeClient, () => fakeClient);
    const active = new Set<string>();
    const controller = new OpenCodeManagedRunController(runner, {
      ...commandHost(),
      intercepted: () => false,
      ...executionActivity(active),
      parseAttachments: () => [],
      persistAttachments: async () => [],
      emit: (runId, type, _payload, status) => {
        releaseTerminal(active, runId, status);
        events.push({ type, ...(status === undefined ? {} : { status }) });
      },
      emitItem: (_runId, item) => items.push(item),
      adopt: () => undefined,
      promote: () => undefined,
      rememberNative: () => undefined,
      send: () => undefined,
      createApproval: () => undefined,
      publishApproval: () => undefined,
      expireApproval: () => undefined
    });

    controller.start(envelope());
    await vi.waitFor(() => expect(fakeClient.prompt).toHaveBeenCalledOnce());
    expect(fakeClient.prompt).toHaveBeenCalledWith(expect.objectContaining({ agent: 'build' }));
    expect(events.some((event) => event.type === 'run.completed')).toBe(false);
    const execution = runner.execution.get('run-1')!;
    expect(execution.sessionId).toBe('bootstrap-1');
    runner.migrateSessionIdentity('bootstrap-1', 'native-1');
    expect(runner.execution.get('run-1')).toEqual({ ...execution, sessionId: 'native-1' });
    expect(runner.execution.get('run-1')?.abort).toBe(execution.abort);

    const listener = vi.mocked(fakeClient.subscribe).mock.calls[0]?.[2];
    listener?.({
      type: 'message.updated',
      properties: {
        info: { id: 'user-message-1', sessionID: 'native-1', role: 'user' }
      }
    });
    listener?.({
      type: 'message.part.updated',
      properties: {
        part: {
          id: 'user-part-1',
          messageID: 'user-message-1',
          sessionID: 'native-1',
          type: 'text',
          text: 'user input',
          time: { start: 1, end: 2 }
        }
      }
    });
    listener?.({
      type: 'message.updated',
      properties: {
        info: {
          id: 'assistant-message-1',
          sessionID: 'native-1',
          role: 'assistant',
          parentID: 'user-message-1'
        }
      }
    });
    listener?.({
      type: 'message.part.updated',
      properties: {
        part: {
          id: 'part-1',
          messageID: 'assistant-message-1',
          sessionID: 'native-1',
          type: 'text',
          text: 'OK',
          time: { start: 1, end: 2 }
        }
      }
    });
    listener?.({
      type: 'message.part.updated',
      properties: {
        part: {
          id: 'part-patch',
          messageID: 'assistant-message-1',
          sessionID: 'native-1',
          type: 'patch',
          files: ['/workspace/src/a.ts']
        }
      }
    });
    listener?.({
      type: 'message.part.updated',
      properties: {
        part: {
          id: 'part-future',
          messageID: 'assistant-message-1',
          sessionID: 'native-1',
          type: 'future-part',
          time: { start: 1, end: 2 }
        }
      }
    });
    listener?.({ type: 'session.idle', properties: { sessionID: 'native-1' } });
    await vi.waitFor(() =>
      expect(events).toContainEqual({ type: 'run.completed', status: 'SUCCEEDED' })
    );
    expect(items).toEqual([
      expect.objectContaining({ kind: 'assistant_message' }),
      expect.objectContaining({
        kind: 'tool_call',
        status: 'COMPLETED',
        payload: expect.objectContaining({ toolName: 'patch' })
      }),
      expect.objectContaining({
        kind: 'unknown',
        payload: { sourceEventType: 'opencode:future-part', label: 'OpenCode future-part' }
      })
    ]);
    expect(active).not.toContain('run-1');
    await runner.stop();
  });
  it.each(['standalone', 'uploaded', 'replacement'])(
    'preserves native images and reuses current files for media fallback: %s',
    async (mode) => {
      const reuseExisting = mode !== 'standalone';
      const attachment = {
        name: 'screen.png',
        mime: 'image/png' as const,
        dataBase64: 'aW1hZ2U='
      };
      const attachments = reuseExisting
        ? [attachment, { ...attachment, dataBase64: 'c2Vjb25k' }]
        : [attachment];
      const paths = ['.mar/temp-files/first/screen.png', '.mar/temp-files/second/screen.png'];
      const fakeClient = {
        configureEnvironment: vi.fn(),
        createSession: vi.fn(async () => ({ id: 'native-image' })),
        subscribe: vi.fn(
          async (
            _cwd: string,
            _signal: AbortSignal,
            _event: (value: unknown) => void,
            ready: () => void
          ) => ready()
        ),
        prompt: vi.fn(async () => undefined),
        stop: vi.fn(async () => undefined)
      } as unknown as OpenCodeServerClient;
      const runner = new OpenCodeRunner(fakeClient, () => fakeClient);
      const persistAttachments = vi.fn(async () => [
        '.mar/temp-files/run-1-opencode-images/screen.png'
      ]);
      const controller = new OpenCodeManagedRunController(runner, {
        ...host(new Set<string>(), []),
        parseAttachments: () => attachments,
        persistAttachments
      });

      const request = envelope();
      if (reuseExisting) {
        const previousTag =
          mode === 'replacement'
            ? serializeComposerTag('mar_attachments', {
                files: [
                  {
                    name: attachment.name,
                    mime: attachment.mime,
                    path: '.mar/temp-files/previous/screen.png'
                  }
                ]
              })
            : '';
        const currentTag = serializeComposerTag('mar_attachments', {
          files: [
            ...paths.map((path) => ({
              name: attachment.name,
              mime: attachment.mime,
              path: `../../${path}`,
              workspacePath: path
            })),
            {
              name: attachment.name,
              mime: 'application/pdf',
              path: '.mar/temp-files/document/screen.png'
            }
          ]
        });
        request.payload = {
          ...(request.payload as Record<string, unknown>),
          input: `hello\n${previousTag}\nReplacement message\n${currentTag}`
        };
      }
      controller.start(request);

      await vi.waitFor(() => expect(fakeClient.prompt).toHaveBeenCalledOnce());
      if (reuseExisting) expect(persistAttachments).not.toHaveBeenCalled();
      else expect(persistAttachments).toHaveBeenCalledWith('/workspace', 'run-1', attachments);
      expect(fakeClient.prompt).toHaveBeenCalledWith(
        expect.objectContaining({
          attachments,
          text: expect.stringContaining(
            reuseExisting ? `../../${paths[0]}` : '.mar/temp-files/run-1-opencode-images/screen.png'
          )
        })
      );
      if (reuseExisting) {
        const text = vi.mocked(fakeClient.prompt).mock.calls[0]?.[0].text;
        expect(
          text?.endsWith(paths.map((path) => `- ${JSON.stringify(`../../${path}`)}`).join('\n'))
        ).toBe(true);
      } else expect(vi.mocked(fakeClient.prompt).mock.calls[0]?.[0].text).toMatch(/^hello\n\n/);
      await runner.stop();
    }
  );
  it('projects the question tool into customizable questions and returns answers in the original order', async () => {
    let listener: ((value: unknown) => void) | undefined;
    const items: Array<Record<string, unknown>> = [];
    const fakeClient = {
      configureEnvironment: vi.fn(),
      createSession: vi.fn(async () => ({ id: 'native-question' })),
      subscribe: vi.fn(
        async (
          _cwd: string,
          signal: AbortSignal,
          event: (value: unknown) => void,
          ready: () => void
        ) => {
          listener = event;
          ready();
          await waitForAbort(signal);
        }
      ),
      prompt: vi.fn(async () => undefined),
      replyQuestion: vi.fn(async () => undefined),
      stop: vi.fn(async () => undefined)
    } as unknown as OpenCodeServerClient;
    const runner = new OpenCodeRunner(fakeClient, () => fakeClient);
    const active = new Set<string>();
    const controller = new OpenCodeManagedRunController(runner, {
      ...host(active, []),
      emitItem: (_runId, item) => items.push(item as Record<string, unknown>)
    });

    controller.start(envelope());
    await vi.waitFor(() => expect(fakeClient.prompt).toHaveBeenCalledOnce());
    listener?.({
      type: 'message.part.updated',
      properties: {
        part: {
          id: 'question-tool-part',
          sessionID: 'native-question',
          type: 'tool',
          tool: 'question',
          callID: 'question-tool-call',
          state: {
            status: 'running',
            input: {
              questions: [
                {
                  question: 'How should files and directories be ordered in the tree?',
                  options: []
                }
              ]
            }
          }
        }
      }
    });
    expect(items).toEqual([]);
    listener?.({
      type: 'question.asked',
      properties: {
        id: 'question-request-1',
        sessionID: 'native-question',
        questions: [
          {
            header: 'Sort order',
            question: 'How should files and directories be ordered in the tree?',
            options: [
              { label: 'Keep mixed alphabetical order by name', description: 'Minimal change' },
              { label: 'Directories first', description: 'VSCode style' }
            ]
          },
          {
            header: 'Upload target',
            question: 'Where should it be uploaded?',
            options: [{ label: 'Follow current tree selection', description: 'Recommended' }],
            multiple: true
          },
          {
            header: 'Third item',
            question: 'Third question?',
            options: [{ label: 'Third item option', description: 'Used for regression testing' }]
          },
          {
            header: 'Fourth item',
            question: 'Fourth question?',
            options: [{ label: 'Fourth item option', description: 'Used for regression testing' }]
          },
          {
            header: 'Fifth item',
            question: 'Fifth question?',
            options: [{ label: 'Fifth item option', description: 'Must not be silently dropped' }]
          }
        ]
      }
    });

    expect(items).toContainEqual(
      expect.objectContaining({
        kind: 'user_input_request',
        status: 'PENDING',
        payload: expect.objectContaining({
          requestId: 'question-request-1',
          questions: [
            expect.objectContaining({
              allowOther: true,
              prompt: 'How should files and directories be ordered in the tree?'
            }),
            expect.objectContaining({
              allowOther: true,
              input: 'MULTI_SELECT',
              multiSelect: true,
              prompt: 'Where should it be uploaded?'
            }),
            expect.objectContaining({ prompt: 'Third question?' }),
            expect.objectContaining({ prompt: 'Fourth question?' }),
            expect.objectContaining({ prompt: 'Fifth question?' })
          ]
        })
      })
    );
    expect(items.filter((item) => item.kind === 'user_input_request')).toHaveLength(1);
    expect(() =>
      controller.respondUserInput('run-1', 'question-request-1', {
        'question-1': ['Valid value', ''],
        'question-2': ['Follow current tree selection'],
        'question-3': ['Third item option'],
        'question-4': ['Fourth item option'],
        'question-5': ['Fifth item option']
      })
    ).toThrow('USER_INPUT_INVALID');
    expect(
      controller.respondUserInput('run-1', 'question-request-1', {
        'question-1': ['Custom sort'],
        'question-2': ['Follow current tree selection'],
        'question-3': ['Third item option'],
        'question-4': ['Fourth item option'],
        'question-5': ['Fifth item option']
      })
    ).toBe(true);
    expect(fakeClient.replyQuestion).toHaveBeenCalledWith('/workspace', 'question-request-1', [
      ['Custom sort'],
      ['Follow current tree selection'],
      ['Third item option'],
      ['Fourth item option'],
      ['Fifth item option']
    ]);
    await runner.stop();
  });
  it('sends the terminal state and clears the active marker even when native Session creation fails', async () => {
    const events: string[] = [];
    const items: Array<{ readonly kind: string; readonly payload: Record<string, unknown> }> = [];
    const fakeClient = {
      configureEnvironment: vi.fn(),
      createSession: vi.fn(async () => {
        throw Object.assign(new Error('Too many requests.'), { status: 429 });
      }),
      stop: vi.fn(async () => undefined)
    } as unknown as OpenCodeServerClient;
    const runner = new OpenCodeRunner(fakeClient, () => fakeClient);
    const active = new Set<string>();
    const controller = new OpenCodeManagedRunController(runner, {
      ...commandHost(),
      intercepted: () => false,
      ...executionActivity(active),
      parseAttachments: () => [],
      persistAttachments: async () => [],
      emit: (runId, type, _payload, status) => {
        releaseTerminal(active, runId, status);
        events.push(type);
      },
      emitItem: (_runId, item) => items.push(item),
      adopt: () => undefined,
      promote: () => undefined,
      rememberNative: () => undefined,
      send: () => undefined,
      createApproval: () => undefined,
      publishApproval: () => undefined,
      expireApproval: () => undefined
    });

    controller.start(envelope());
    await vi.waitFor(() => expect(events).toContain('run.failed'));
    expect(items).toContainEqual(
      expect.objectContaining({
        kind: 'error',
        payload: expect.objectContaining({
          code: 'HTTP_429',
          httpStatus: 429,
          message: 'Too many requests.'
        })
      })
    );
    expect(active).not.toContain('run-1');
    await runner.stop();
  });
  it('switches /plan state and sends subsequent messages to the native Plan Agent', async () => {
    let listener: ((value: unknown) => void) | undefined;
    const items: unknown[] = [];
    const fakeClient = {
      configureEnvironment: vi.fn(),
      createSession: vi.fn(async () => ({ id: 'native-plan' })),
      subscribe: vi.fn(
        async (
          _cwd: string,
          signal: AbortSignal,
          event: (value: unknown) => void,
          ready: () => void
        ) => {
          listener = event;
          ready();
          await waitForAbort(signal);
        }
      ),
      prompt: vi.fn(async () => undefined),
      stop: vi.fn(async () => undefined)
    } as unknown as OpenCodeServerClient;
    const runner = new OpenCodeRunner(fakeClient, () => fakeClient);
    const active = new Set<string>();
    const commandState = commandHost();
    const controller = new OpenCodeManagedRunController(runner, {
      ...host(active, []),
      ...commandState,
      emitItem: (_runId, item) => items.push(item)
    });
    const session = { id: 'session-plan' } as NodeAgentSession;
    const command = {
      id: 'plan',
      runner: 'opencode',
      interaction: 'TOGGLE'
    } as never;

    await expect(
      controller.executeCommand(session, command, { secretEnvironment: {} })
    ).resolves.toMatchObject({
      command: 'plan',
      states: [
        expect.objectContaining({
          commandId: 'plan',
          active: true,
          continuation: { label: 'Implement', prompt: 'Implement the plan above.' }
        })
      ]
    });
    controller.start(envelope('plan'));
    await vi.waitFor(() =>
      expect(fakeClient.prompt).toHaveBeenCalledWith(expect.objectContaining({ agent: 'plan' }))
    );
    listener?.({
      type: 'message.updated',
      properties: {
        info: {
          id: 'assistant-plan-message',
          sessionID: 'native-plan',
          role: 'assistant',
          parentID: 'user-plan-message'
        }
      }
    });
    listener?.({
      type: 'message.part.updated',
      properties: {
        part: {
          id: 'plan-part',
          messageID: 'assistant-plan-message',
          sessionID: 'native-plan',
          type: 'text',
          text: 'Implementation plan',
          time: { start: 1, end: 2 }
        }
      }
    });
    expect(items).toContainEqual(
      expect.objectContaining({
        kind: 'plan',
        payload: { explanation: 'Implementation plan', steps: [] }
      })
    );
    await expect(
      controller.executeCommand(session, command, { secretEnvironment: {} })
    ).resolves.toMatchObject({ states: [] });
    await runner.stop();
  });
  it('ends the Run on failure before subscription setup without leaving a permanently waiting startup task', async () => {
    const events: string[] = [];
    const fakeClient = {
      configureEnvironment: vi.fn(),
      createSession: vi.fn(async () => ({ id: 'native-1' })),
      subscribe: vi.fn(async () => {
        throw new Error('SUBSCRIBE_FAILED');
      }),
      stop: vi.fn(async () => undefined)
    } as unknown as OpenCodeServerClient;
    const runner = new OpenCodeRunner(fakeClient, () => fakeClient);
    const active = new Set<string>();
    const controller = new OpenCodeManagedRunController(runner, host(active, events));

    controller.start(envelope());
    await vi.waitFor(() => expect(events).toContain('run.failed'));
    expect(active).not.toContain('run-1');
    await runner.stop();
  });
  it.each(['CANCEL', 'INTERRUPT'] as const)(
    'does not submit a prompt after %s finishes during attachment persistence',
    async (intent) => {
      const attachment = {
        name: 'screen.png',
        mime: 'image/png' as const,
        dataBase64: 'aW1hZ2U='
      };
      const gate = Promise.withResolvers<readonly string[]>();
      const persistAttachments = vi.fn(() => gate.promise);
      const emit = vi.fn();
      const adopt = vi.fn();
      const fakeClient = {
        configureEnvironment: vi.fn(),
        createSession: vi.fn(async () => ({ id: 'native-1' })),
        subscribe: vi.fn(
          async (
            _cwd: string,
            signal: AbortSignal,
            _event: (value: unknown) => void,
            ready: () => void
          ) => {
            ready();
            await new Promise<void>((resolve) =>
              signal.addEventListener('abort', () => resolve(), { once: true })
            );
          }
        ),
        prompt: vi.fn(async () => undefined),
        abort: vi.fn(async () => undefined),
        stop: vi.fn(async () => undefined)
      } as unknown as OpenCodeServerClient;
      const runner = new OpenCodeRunner(
        { stop: vi.fn(async () => undefined) } as unknown as OpenCodeServerClient,
        () => fakeClient
      );
      const release = vi.spyOn(runner, 'releaseManagedClient');
      const active = new Set<string>();
      emit.mockImplementation((runId, _type, _payload, status) =>
        releaseTerminal(active, runId, status)
      );
      const controller = new OpenCodeManagedRunController(runner, {
        ...host(active, []),
        parseAttachments: () => [attachment],
        persistAttachments,
        emit,
        adopt
      });

      try {
        controller.start(envelope());
        await vi.waitFor(() => expect(persistAttachments).toHaveBeenCalledOnce());
        expect(adopt).toHaveBeenCalledOnce();
        expect(persistAttachments).toHaveBeenCalledWith('/workspace', 'run-1', [attachment]);
        expect(fakeClient.prompt).not.toHaveBeenCalled();
        const subscription = vi.mocked(fakeClient.subscribe).mock.calls[0]!;
        expect(controller.cancel('run-1', intent)).toBe(true);
        await vi.waitFor(() => expect(active).not.toContain('run-1'));
        const status = intent === 'CANCEL' ? 'CANCELLED' : 'INTERRUPTED';
        expect(emit).toHaveBeenLastCalledWith('run-1', 'run.completed', { status }, status);
        expect(subscription[1].aborted).toBe(true);
        expect(runner.execution.has('run-1')).toBe(false);
        expect(release).toHaveBeenCalledExactlyOnceWith(fakeClient);
        expect(fakeClient.stop).toHaveBeenCalledOnce();

        gate.resolve(['.mar/temp-files/run-1/screen.png']);
        // Drain the attachment continuation, not an arbitrary delay before a negative assertion.
        await new Promise<void>((resolve) => setImmediate(resolve));
        subscription[2]({ type: 'session.idle', properties: { sessionID: 'native-1' } });
        expect(fakeClient.prompt).not.toHaveBeenCalled();
        expect(emit.mock.calls.filter(([, type]) => type === 'run.completed')).toHaveLength(1);
        expect(emit.mock.calls.some(([, type]) => type === 'run.failed')).toBe(false);
        expect(release).toHaveBeenCalledOnce();
        expect(fakeClient.stop).toHaveBeenCalledOnce();
        expect(controller.cancel('run-1', intent)).toBe(false);
      } finally {
        gate.resolve([]);
        await runner.stop();
      }
    }
  );
  it('fails without submitting a prompt when the subscription ends before ready', async () => {
    const subscriptions = createControlledSubscriptions();
    const events: string[] = [];
    const fakeClient = {
      configureEnvironment: vi.fn(),
      createSession: vi.fn(async () => ({ id: 'native-1' })),
      subscribe: subscriptions.subscribe,
      prompt: vi.fn(async () => undefined),
      sessionStatus: vi.fn(async () => ({ type: 'idle' })),
      messages: vi.fn(async () => []),
      abort: vi.fn(async () => undefined),
      stop: vi.fn(async () => undefined)
    } as unknown as OpenCodeServerClient;
    const runner = new OpenCodeRunner(fakeClient, () => fakeClient);
    const active = new Set<string>();
    const controller = new OpenCodeManagedRunController(runner, host(active, events));

    try {
      controller.start(envelope());
      await vi.waitFor(() => expect(subscriptions.attempts).toHaveLength(1));
      subscriptions.attempts[0]!.end();

      await vi.waitFor(() => expect(events).toContain('run.failed'));
      expect(fakeClient.prompt).not.toHaveBeenCalled();
      expect(fakeClient.sessionStatus).not.toHaveBeenCalled();
      expect(fakeClient.messages).not.toHaveBeenCalled();
      expect(active).not.toContain('run-1');
    } finally {
      await runner.stop();
    }
  });
  it.each(['CANCEL', 'INTERRUPT'] as const)(
    'projects a rejected abort as run.failed without unhandled rejection or reconciliation for %s',
    async (intent) => {
      const subscriptions = createControlledSubscriptions();
      const events: string[] = [];
      const items: Array<{ readonly kind: string; readonly payload: Record<string, unknown> }> = [];
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on('unhandledRejection', onUnhandled);
      const fakeClient = {
        configureEnvironment: vi.fn(),
        createSession: vi.fn(async () => ({ id: 'native-1' })),
        subscribe: subscriptions.subscribe,
        prompt: vi.fn(async () => undefined),
        sessionStatus: vi.fn(async () => ({ type: 'idle' })),
        messages: vi.fn(async () => []),
        abort: vi.fn(async () => {
          throw new Error('ABORT_REJECTED');
        }),
        stop: vi.fn(async () => undefined)
      } as unknown as OpenCodeServerClient;
      const runner = new OpenCodeRunner(fakeClient, () => fakeClient);
      const active = new Set<string>();
      const controller = new OpenCodeManagedRunController(runner, {
        ...host(active, events),
        emitItem: (_runId, item) =>
          items.push(item as { readonly kind: string; readonly payload: Record<string, unknown> })
      });

      try {
        controller.start(envelope());
        await vi.waitFor(() => expect(subscriptions.attempts).toHaveLength(1));
        subscriptions.attempts[0]!.ready();
        await vi.waitFor(() => expect(fakeClient.prompt).toHaveBeenCalledOnce());

        expect(controller.cancel('run-1', intent)).toBe(true);
        await vi.waitFor(() => expect(events).toContain('run.failed'));
        await new Promise<void>((resolve) => setImmediate(resolve));

        expect(events.filter((type) => type === 'run.failed')).toHaveLength(1);
        expect(events).not.toContain('run.completed');
        expect(items).toContainEqual(
          expect.objectContaining({
            kind: 'error',
            payload: expect.objectContaining({ message: 'ABORT_REJECTED' })
          })
        );
        expect(fakeClient.sessionStatus).not.toHaveBeenCalled();
        expect(fakeClient.messages).not.toHaveBeenCalled();
        expect(subscriptions.attempts).toHaveLength(1);
        expect(active).not.toContain('run-1');
        expect(runner.execution.has('run-1')).toBe(false);
        expect(unhandled).toEqual([]);
      } finally {
        process.off('unhandledRejection', onUnhandled);
        await runner.stop();
      }
    }
  );
  it.each(['success', 'failure'] as const)(
    'does not restore admission after a late prompt response follows cancellation %s',
    async (outcome) => {
      const subscriptions = createControlledSubscriptions();
      const prompt = Promise.withResolvers<void>();
      const events: string[] = [];
      const fakeClient = {
        configureEnvironment: vi.fn(),
        createSession: vi.fn(async () => ({ id: 'native-1' })),
        subscribe: subscriptions.subscribe,
        prompt: vi.fn(() => prompt.promise),
        abort: vi.fn(async () => {
          if (outcome === 'failure') throw new Error('ABORT_FAILED');
        }),
        stop: vi.fn(async () => undefined)
      } as unknown as OpenCodeServerClient;
      const runner = new OpenCodeRunner(
        { stop: vi.fn(async () => undefined) } as unknown as OpenCodeServerClient,
        () => fakeClient
      );
      const release = vi.spyOn(runner, 'releaseManagedClient');
      const active = new Set<string>();
      const controller = new OpenCodeManagedRunController(runner, host(active, events));
      try {
        controller.start(envelope());
        await vi.waitFor(() => expect(subscriptions.attempts).toHaveLength(1));
        subscriptions.attempts[0]!.ready();
        await vi.waitFor(() => expect(fakeClient.prompt).toHaveBeenCalledOnce());
        expect(controller.cancel('run-1', 'CANCEL')).toBe(true);
        await vi.waitFor(() => expect(active.has('run-1')).toBe(false));
        prompt.resolve();
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(events.filter((type) => type === 'run.completed' || type === 'run.failed')).toEqual([
          outcome === 'success' ? 'run.completed' : 'run.failed'
        ]);
        expect(runner.execution.has('run-1')).toBe(false);
        // Terminal Run IDs must not remain retained by admission bookkeeping.
        expect(Reflect.get(controller, 'promptAdmitted')).toEqual(new Set());
        expect(release).toHaveBeenCalledExactlyOnceWith(fakeClient);
        expect(fakeClient.stop).toHaveBeenCalledOnce();
      } finally {
        prompt.resolve();
        await runner.stop();
      }
    }
  );
  it.each(['beforeReady', 'afterReady', 'duringStatus'] as const)(
    'lets pending cancellation own termination at %s without continuing reconciliation',
    async (phase) => {
      const subscriptions = createControlledSubscriptions();
      const abortGate = Promise.withResolvers<void>();
      const statusGate = Promise.withResolvers<{ type: 'idle' }>();
      const events: string[] = [];
      const fakeClient = {
        configureEnvironment: vi.fn(),
        createSession: vi.fn(async () => ({ id: 'native-1' })),
        subscribe: subscriptions.subscribe,
        prompt: vi.fn(async () => undefined),
        sessionStatus: vi.fn(() => statusGate.promise),
        messages: vi.fn(async () => []),
        abort: vi.fn(() => abortGate.promise),
        stop: vi.fn(async () => undefined)
      } as unknown as OpenCodeServerClient;
      const runner = new OpenCodeRunner(fakeClient, () => fakeClient);
      const active = new Set<string>();
      const controller = new OpenCodeManagedRunController(runner, host(active, events));

      try {
        controller.start(envelope());
        await vi.waitFor(() => expect(subscriptions.attempts).toHaveLength(1));
        if (phase !== 'beforeReady') {
          subscriptions.attempts[0]!.ready();
          await vi.waitFor(() => expect(fakeClient.prompt).toHaveBeenCalledOnce());
        }
        if (phase === 'duringStatus') {
          subscriptions.attempts[0]!.end();
          await vi.waitFor(() => expect(subscriptions.attempts).toHaveLength(2));
          subscriptions.attempts[1]!.ready();
          await vi.waitFor(() => expect(fakeClient.sessionStatus).toHaveBeenCalledOnce());
        }
        expect(controller.cancel('run-1', 'CANCEL')).toBe(true);
        statusGate.resolve({ type: 'idle' });
        subscriptions.attempts.at(-1)!.end();
        await new Promise<void>((resolve) => setImmediate(resolve));

        expect(subscriptions.attempts).toHaveLength(phase === 'duringStatus' ? 2 : 1);
        expect(fakeClient.sessionStatus).toHaveBeenCalledTimes(phase === 'duringStatus' ? 1 : 0);
        expect(fakeClient.messages).not.toHaveBeenCalled();
        expect(events).not.toContain('run.failed');
        expect(events).not.toContain('run.completed');
        expect(fakeClient.prompt).toHaveBeenCalledTimes(phase === 'beforeReady' ? 0 : 1);
        abortGate.resolve();
        await vi.waitFor(() => expect(events).toContain('run.completed'));
        expect(active).not.toContain('run-1');
      } finally {
        statusGate.resolve({ type: 'idle' });
        abortGate.resolve();
        await runner.stop();
      }
    }
  );
  it.each(['EOF', 'rejection'] as const)(
    'reconciles messages and completes from official idle after subscription %s',
    async (endKind) => {
      const subscriptions = createControlledSubscriptions();
      const promptGate = Promise.withResolvers<void>();
      const events: string[] = [];
      const items: Array<Record<string, unknown>> = [];
      let messageCreatedAt = 0;
      let promptGateResolved = false;
      const fakeClient = {
        configureEnvironment: vi.fn(),
        createSession: vi.fn(async () => ({ id: 'native-1' })),
        subscribe: subscriptions.subscribe,
        prompt: vi.fn(() => promptGate.promise),
        sessionStatus: vi.fn(async (_cwd: string, _sessionId: string, _signal: AbortSignal) => ({
          type: 'idle' as const
        })),
        messages: vi.fn(
          async (
            _cwd: string,
            _sessionId: string,
            _limit: number,
            _options: { readonly since: number; readonly signal: AbortSignal }
          ) => {
            messageCreatedAt = Date.now();
            return recoveredAssistantMessage(messageCreatedAt);
          }
        ),
        abort: vi.fn(async () => undefined),
        stop: vi.fn(async () => undefined)
      } as unknown as OpenCodeServerClient;
      const runner = new OpenCodeRunner(fakeClient, () => fakeClient);
      const active = new Set<string>();
      const controller = new OpenCodeManagedRunController(runner, {
        ...host(active, events),
        emitItem: (_runId, item) => items.push(item as Record<string, unknown>)
      });

      try {
        controller.start(envelope());
        await vi.waitFor(() => expect(subscriptions.attempts).toHaveLength(1));
        subscriptions.attempts[0]!.ready();
        await vi.waitFor(() => expect(fakeClient.prompt).toHaveBeenCalledOnce());
        subscriptions.attempts[0]!.end(
          endKind === 'rejection' ? new Error('INITIAL_SSE_FAILED') : undefined
        );

        // The initial prompt must settle before a replacement subscription or history query starts.
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(subscriptions.attempts).toHaveLength(1);
        expect(fakeClient.sessionStatus).not.toHaveBeenCalled();
        expect(fakeClient.messages).not.toHaveBeenCalled();
        promptGate.resolve();
        promptGateResolved = true;

        await vi.waitFor(() => expect(subscriptions.attempts).toHaveLength(2));
        expect(fakeClient.sessionStatus).not.toHaveBeenCalled();
        expect(fakeClient.messages).not.toHaveBeenCalled();
        subscriptions.attempts[1]!.ready();
        await vi.waitFor(() => expect(events).toContain('run.completed'));

        expect(fakeClient.prompt).toHaveBeenCalledOnce();
        expect(events).not.toContain('run.performance');
        expect(events).toContain('run.usage');
        expect(fakeClient.sessionStatus).toHaveBeenCalledWith(
          '/workspace',
          'native-1',
          expect.any(AbortSignal)
        );
        expect(fakeClient.messages).toHaveBeenCalledWith(
          '/workspace',
          'native-1',
          100,
          expect.objectContaining({ since: expect.any(Number), signal: expect.any(AbortSignal) })
        );
        const since = vi.mocked(fakeClient.messages).mock.calls[0]?.[3]?.since;
        expect(messageCreatedAt).toBeGreaterThanOrEqual(since ?? Infinity);
        expect(items).toContainEqual(
          expect.objectContaining({
            kind: 'assistant_message',
            payload: expect.objectContaining({ text: 'Recovered output' })
          })
        );
        expect(active).not.toContain('run-1');
        expect(subscriptions.attempts).toHaveLength(2);
      } finally {
        if (!promptGateResolved) promptGate.resolve();
        await runner.stop();
      }
    }
  );
  it('keeps newer reconciled text when the recovery buffer contains an older Part update', async () => {
    const subscriptions = createControlledSubscriptions();
    const historyGate = Promise.withResolvers<readonly unknown[]>();
    const events: string[] = [];
    const items: Array<Record<string, unknown>> = [];
    let historyResolved = false;
    const fakeClient = {
      configureEnvironment: vi.fn(),
      createSession: vi.fn(async () => ({ id: 'native-1' })),
      subscribe: subscriptions.subscribe,
      prompt: vi.fn(async () => undefined),
      sessionStatus: vi.fn(async (_cwd: string, _sessionId: string, _signal: AbortSignal) => ({
        type: 'busy' as const
      })),
      messages: vi.fn(
        async (
          _cwd: string,
          _sessionId: string,
          _limit: number,
          _options: { readonly since: number; readonly signal: AbortSignal }
        ) => historyGate.promise
      ),
      abort: vi.fn(async () => undefined),
      stop: vi.fn(async () => undefined)
    } as unknown as OpenCodeServerClient;
    const runner = new OpenCodeRunner(fakeClient, () => fakeClient);
    const active = new Set<string>();
    const controller = new OpenCodeManagedRunController(runner, {
      ...host(active, events),
      emitItem: (_runId, item) => items.push(item as Record<string, unknown>)
    });

    try {
      controller.start(envelope());
      await vi.waitFor(() => expect(subscriptions.attempts).toHaveLength(1));
      subscriptions.attempts[0]!.ready();
      await vi.waitFor(() => expect(fakeClient.prompt).toHaveBeenCalledOnce());
      subscriptions.attempts[0]!.end();
      await vi.waitFor(() => expect(subscriptions.attempts).toHaveLength(2));
      subscriptions.attempts[1]!.ready();
      await vi.waitFor(() => expect(fakeClient.messages).toHaveBeenCalledOnce());

      const snapshot = recoveredAssistantMessage(Date.now(), 'Latest full output')[0]!;
      subscriptions.attempts[1]!.event({
        type: 'message.updated',
        properties: { info: snapshot.info }
      });
      subscriptions.attempts[1]!.event({
        type: 'message.part.updated',
        properties: {
          part: { ...snapshot.parts[0], text: 'Older short output' }
        }
      });
      historyGate.resolve([snapshot]);
      historyResolved = true;

      await vi.waitFor(() =>
        expect(items.filter((item) => item.kind === 'assistant_message')).toHaveLength(2)
      );
      expect(items.at(-1)).toMatchObject({
        kind: 'assistant_message',
        payload: { text: 'Latest full output' }
      });
      expect(events).not.toContain('run.failed');
      subscriptions.attempts[1]!.event({
        type: 'session.idle',
        properties: { sessionID: 'native-1' }
      });
      await vi.waitFor(() => expect(events).toContain('run.completed'));
    } finally {
      if (!historyResolved) historyGate.resolve([]);
      await runner.stop();
    }
  });
  it.each(['busy', 'retry'] as const)(
    'continues consuming the recovered SSE stream while official status is %s',
    async (status) => {
      const subscriptions = createControlledSubscriptions();
      const events: string[] = [];
      const items: Array<Record<string, unknown>> = [];
      const fakeClient = {
        configureEnvironment: vi.fn(),
        createSession: vi.fn(async () => ({ id: 'native-1' })),
        subscribe: subscriptions.subscribe,
        prompt: vi.fn(async () => undefined),
        sessionStatus: vi.fn(async (_cwd: string, _sessionId: string, _signal: AbortSignal) => ({
          type: status
        })),
        messages: vi.fn(
          async (
            _cwd: string,
            _sessionId: string,
            _limit: number,
            _options: { readonly since: number; readonly signal: AbortSignal }
          ) => recoveredAssistantMessage(Date.now())
        ),
        abort: vi.fn(async () => undefined),
        stop: vi.fn(async () => undefined)
      } as unknown as OpenCodeServerClient;
      const runner = new OpenCodeRunner(fakeClient, () => fakeClient);
      const active = new Set<string>();
      const controller = new OpenCodeManagedRunController(runner, {
        ...host(active, events),
        emitItem: (_runId, item) => items.push(item as Record<string, unknown>)
      });

      try {
        controller.start(envelope());
        await vi.waitFor(() => expect(subscriptions.attempts).toHaveLength(1));
        subscriptions.attempts[0]!.ready();
        await vi.waitFor(() => expect(fakeClient.prompt).toHaveBeenCalledOnce());
        subscriptions.attempts[0]!.end();
        await vi.waitFor(() => expect(subscriptions.attempts).toHaveLength(2));
        subscriptions.attempts[1]!.ready();
        await vi.waitFor(() =>
          expect(items).toContainEqual(
            expect.objectContaining({
              kind: 'assistant_message',
              payload: expect.objectContaining({ text: 'Recovered output' })
            })
          )
        );
        expect(events).not.toContain('run.completed');
        expect(active).toContain('run-1');

        const created = Date.now();
        subscriptions.attempts[1]!.event({
          type: 'message.updated',
          properties: {
            info: {
              id: 'live-assistant',
              sessionID: 'native-1',
              role: 'assistant',
              parentID: 'user-live',
              time: { created }
            }
          }
        });
        subscriptions.attempts[1]!.event({
          type: 'message.part.updated',
          properties: {
            part: {
              id: 'live-part',
              messageID: 'live-assistant',
              sessionID: 'native-1',
              type: 'text',
              text: 'Live after recovery',
              time: { start: created, end: created + 1 }
            }
          }
        });
        await vi.waitFor(() =>
          expect(items).toContainEqual(
            expect.objectContaining({
              kind: 'assistant_message',
              payload: expect.objectContaining({ text: 'Live after recovery' })
            })
          )
        );
        subscriptions.attempts[1]!.event({
          type: 'session.idle',
          properties: { sessionID: 'native-1' }
        });
        await vi.waitFor(() => expect(events).toContain('run.completed'));
        expect(fakeClient.prompt).toHaveBeenCalledOnce();
        expect(subscriptions.attempts).toHaveLength(2);
      } finally {
        await runner.stop();
      }
    }
  );
  it.each(['EOF', 'rejection'] as const)(
    'fails without reconnecting when the recovery subscription ends by %s',
    async (endKind) => {
      const subscriptions = createControlledSubscriptions();
      const events: string[] = [];
      const fakeClient = {
        configureEnvironment: vi.fn(),
        createSession: vi.fn(async () => ({ id: 'native-1' })),
        subscribe: subscriptions.subscribe,
        prompt: vi.fn(async () => undefined),
        sessionStatus: vi.fn(async (_cwd: string, _sessionId: string, _signal: AbortSignal) => ({
          type: 'busy' as const
        })),
        messages: vi.fn(
          async (
            _cwd: string,
            _sessionId: string,
            _limit: number,
            _options: { readonly since: number; readonly signal: AbortSignal }
          ) => recoveredAssistantMessage(Date.now())
        ),
        abort: vi.fn(async () => undefined),
        stop: vi.fn(async () => undefined)
      } as unknown as OpenCodeServerClient;
      const runner = new OpenCodeRunner(fakeClient, () => fakeClient);
      const active = new Set<string>();
      const controller = new OpenCodeManagedRunController(runner, host(active, events));

      try {
        controller.start(envelope());
        await vi.waitFor(() => expect(subscriptions.attempts).toHaveLength(1));
        subscriptions.attempts[0]!.ready();
        await vi.waitFor(() => expect(fakeClient.prompt).toHaveBeenCalledOnce());
        subscriptions.attempts[0]!.end();
        await vi.waitFor(() => expect(subscriptions.attempts).toHaveLength(2));
        subscriptions.attempts[1]!.ready();
        await vi.waitFor(() => expect(fakeClient.messages).toHaveBeenCalledOnce());
        subscriptions.attempts[1]!.end(
          endKind === 'rejection' ? new Error('RECOVERY_SSE_FAILED') : undefined
        );

        await vi.waitFor(() => expect(events).toContain('run.failed'));
        expect(events).not.toContain('run.completed');
        expect(fakeClient.prompt).toHaveBeenCalledOnce();
        expect(subscriptions.attempts).toHaveLength(2);
        expect(active).not.toContain('run-1');
      } finally {
        await runner.stop();
      }
    }
  );
  it.each(['sessionStatus', 'messages'] as const)(
    'fails without another reconnect when reconciliation %s rejects',
    async (failure) => {
      const subscriptions = createControlledSubscriptions();
      const events: string[] = [];
      const fakeClient = {
        configureEnvironment: vi.fn(),
        createSession: vi.fn(async () => ({ id: 'native-1' })),
        subscribe: subscriptions.subscribe,
        prompt: vi.fn(async () => undefined),
        sessionStatus: vi.fn(async (_cwd: string, _sessionId: string, _signal: AbortSignal) => {
          if (failure === 'sessionStatus') throw new Error('STATUS_LOOKUP_FAILED');
          return { type: 'busy' as const };
        }),
        messages: vi.fn(
          async (
            _cwd: string,
            _sessionId: string,
            _limit: number,
            _options: { readonly since: number; readonly signal: AbortSignal }
          ) => {
            if (failure === 'messages') throw new Error('MESSAGE_HISTORY_FAILED');
            return [];
          }
        ),
        abort: vi.fn(async () => undefined),
        stop: vi.fn(async () => undefined)
      } as unknown as OpenCodeServerClient;
      const runner = new OpenCodeRunner(fakeClient, () => fakeClient);
      const active = new Set<string>();
      const controller = new OpenCodeManagedRunController(runner, host(active, events));

      try {
        controller.start(envelope());
        await vi.waitFor(() => expect(subscriptions.attempts).toHaveLength(1));
        subscriptions.attempts[0]!.ready();
        await vi.waitFor(() => expect(fakeClient.prompt).toHaveBeenCalledOnce());
        subscriptions.attempts[0]!.end();
        await vi.waitFor(() => expect(subscriptions.attempts).toHaveLength(2));
        subscriptions.attempts[1]!.ready();

        await vi.waitFor(() => expect(events).toContain('run.failed'));
        expect(fakeClient.sessionStatus).toHaveBeenCalledOnce();
        expect(fakeClient.messages).toHaveBeenCalledTimes(failure === 'messages' ? 1 : 0);
        expect(fakeClient.prompt).toHaveBeenCalledOnce();
        expect(subscriptions.attempts).toHaveLength(2);
        expect(active).not.toContain('run-1');
      } finally {
        await runner.stop();
      }
    }
  );
  it('sends one terminal Run state and releases the Run once when cancellation races the SSE terminal state', async () => {
    const events: string[] = [];
    const subscriptions = createControlledSubscriptions();
    const fakeClient = {
      configureEnvironment: vi.fn(),
      createSession: vi.fn(async () => ({ id: 'native-1' })),
      subscribe: subscriptions.subscribe,
      prompt: vi.fn(async () => undefined),
      sessionStatus: vi.fn(async () => ({ type: 'idle' })),
      messages: vi.fn(async () => []),
      abort: vi.fn(async () => {
        subscriptions.attempts[0]?.event({
          type: 'session.idle',
          properties: { sessionID: 'native-1' }
        });
      }),
      stop: vi.fn(async () => undefined)
    } as unknown as OpenCodeServerClient;
    const runner = new OpenCodeRunner(
      { stop: vi.fn(async () => undefined) } as unknown as OpenCodeServerClient,
      () => fakeClient
    );
    const release = vi.spyOn(runner, 'releaseManagedClient');
    const active = new Set<string>();
    const controller = new OpenCodeManagedRunController(runner, host(active, events));

    controller.start(envelope());
    await vi.waitFor(() => expect(subscriptions.attempts).toHaveLength(1));
    subscriptions.attempts[0]!.ready();
    await vi.waitFor(() => expect(fakeClient.prompt).toHaveBeenCalledOnce());
    expect(controller.cancel('run-1', 'CANCEL')).toBe(true);
    await vi.waitFor(() => expect(active).not.toContain('run-1'));
    expect(events.filter((event) => event === 'run.completed')).toHaveLength(1);
    expect(release).toHaveBeenCalledExactlyOnceWith(fakeClient);
    expect(fakeClient.sessionStatus).not.toHaveBeenCalled();
    expect(fakeClient.messages).not.toHaveBeenCalled();
    expect(runner.execution.has('run-1')).toBe(false);
    await runner.stop();
    expect(fakeClient.stop).toHaveBeenCalledOnce();
  });
});
it.each(['permission', 'question'])(
  'fails the active run when the native %s reply is rejected',
  async (kind) => {
    const subscriptions = createControlledSubscriptions();
    const reply = vi.fn(async () => {
      throw new Error('REPLY_FAILED');
    });
    const fake = {
      configureEnvironment: vi.fn(),
      createSession: async () => ({ id: 'native' }),
      subscribe: subscriptions.subscribe,
      prompt: vi.fn(async () => undefined),
      replyQuestion: reply,
      replyPermission: reply,
      stop: async () => undefined
    } as unknown as OpenCodeServerClient;
    const runner = new OpenCodeRunner(fake, () => fake),
      active = new Set<string>(),
      events: string[] = [],
      items: string[] = [];
    const controller = new OpenCodeManagedRunController(runner, {
      ...host(active, events),
      emitItem: (_, item) => items.push(item.kind + ':' + item.status)
    });
    try {
      controller.start(envelope());
      await vi.waitFor(() => expect(subscriptions.attempts).toHaveLength(1));
      const stream = subscriptions.attempts[0]!;
      stream.ready();
      await vi.waitFor(() => expect(fake.prompt).toHaveBeenCalledOnce());
      stream.event({
        type: kind + '.asked',
        properties: { sessionID: 'native', id: 'req', questions: [{ question: 'Why?' }] }
      });
      if (kind === 'question')
        expect(controller.respondUserInput('run-1', 'req', { 'question-1': ['answer'] })).toBe(
          true
        );
      else
        expect(
          controller.decideApproval({
            runId: 'run-1',
            approvalId: 'opencode:req',
            decision: 'APPROVED'
          })
        ).toBe(true);
      await vi.waitFor(() => expect(events).toContain('run.failed'));
      expect(items).not.toContain('user_input_request:COMPLETED');
      expect(active.size).toBe(0);
      expect(reply).toHaveBeenCalledOnce();
    } finally {
      await runner.stop();
    }
  }
);
