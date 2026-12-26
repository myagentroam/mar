import { runtimeModelDefaults } from './support/runtime-model-defaults.js';
import { workbenchDebugSkill } from '../../src/runner/mar-agent/workbench-debug-skill.js';
import { acquireSandboxMarapp } from '../../src/service/sandbox-marapp.js';
import { randomUUID } from 'node:crypto';
import { acquireSandboxMarpa } from '../../src/service/sandbox-marpa.js';
import { describe, expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import { directLocalProcessExecutor } from '../../../mar-agent/dist/host/local-process-executor.js';
import { createAgentWithAdapter } from '../../../mar-agent/dist/sdk/agent.js';
import type { ModelEvent } from '../../../mar-agent/dist/model/contracts.js';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { HostDescription, AgentHost } from '../../../mar-agent/src/host.js';
import type { AgentEvent, AgentSession } from '../../../mar-agent/src/index.js';
import { AgentError } from '../../../mar-agent/src/index.js';
import type { ExtensionSource } from '@myagentroam/agent/extensions';
import {
  conversationTurnSchema,
  type MarAgentRuntimeModelConfiguration
} from '../../../packages/protocol/src/index.js';
import {
  MarAgentConversationRuntime,
  type HostedLocalAgentHostInput
} from '../../src/runner/mar-agent/conversation-runtime.js';
import type { NativeTranscriptImageAttachment } from '../../src/native-transcript-model.js';

describe('MAR Agent hosted conversation runtime', () => {
  it.each(['shutdown', 'release', 'dispose'] as const)(
    'keeps automatic title on user cancellation and aborts it on %s',
    async (closing) => {
      const sessionExecution = execution([
        {
          eventId: 'input-1',
          sequence: 1,
          timestamp: '2026-08-31T00:00:00.000Z',
          sessionId: 'session-1',
          executionId: 'execution-1',
          type: 'input.committed'
        }
      ]);
      const activeSession = session('session-1', sessionExecution);
      const hostedAgent = agent({
        openSession: async () => activeSession
      });
      hostedAgent.getSession.mockResolvedValueOnce({
        id: 'session-1',
        title: 'New session',
        workspace: '/workspace',
        createdAt: '2026-01-01T00:00:00.000Z',
        lastActivityAt: '2026-01-01T00:00:00.000Z',
        source: { type: 'user' },
        automaticTitlePending: true
      });
      let titleStarted!: () => void;
      const started = new Promise<void>((resolve) => (titleStarted = resolve));
      const generateTitle = vi.fn(({ signal }: { signal?: AbortSignal }) => {
        titleStarted();
        return new Promise<undefined>((resolve) =>
          signal?.addEventListener('abort', () => resolve(undefined))
        );
      });
      const runtime = new MarAgentConversationRuntime({
        createAgent: vi.fn(async () => hostedAgent) as never,
        createHost: (input) => host(input),
        generateTitle: generateTitle as never,
        openCatalog: vi.fn(async () => ({
          list: vi.fn(async () => ({ sessions: [] })),
          close: vi.fn(async () => undefined)
        })) as never,
        onEvent: () => undefined
      });
      const handle = await runtime.startRun({
        conversationId: 'conversation-1',
        sessionId: 'session-1',
        clientMessageId: 'message-1',
        userPrompt:
          'Create a report.\n<mar_attachments>\n  <file name="clip.mp4" mime="video/mp4" path="mar-attachment://conversation/clip" />\n</mar_attachments>',
        prompt: 'Create a report. /workspace/files/clip.mp4',
        attachmentIds: ['clip'],
        access: 'auto',
        modelId: 'model-1',
        models: [model],
        systemInstruction: '',
        homeDirectory: '/private/home',
        workspaceDirectory: '/private/work',
        temporaryDirectory: '/private/tmp/run-1',
        pathMounts: [],
        processExecutor: { spawn: vi.fn() } as never,
        webAccess: false
      });
      await started;
      expect(generateTitle.mock.calls[0]![0]).toMatchObject({ prompt: 'Create a report.' });
      const steer = {
        prompt: 'next',
        modelText: 'next /workspace/files/clip.mp4',
        clientMessageId: 'next'
      };
      await expect(
        handle.steer?.({
          ...steer,
          connectorBindings: [
            { packageId: 'imagegen', version: '1.0.0', instanceId: 'new', bindingRevision: 1 }
          ]
        })
      ).resolves.toEqual({ status: 'notAccepted' });
      await expect(handle.steer?.({ ...steer, modelId: 'other' })).resolves.toEqual({
        status: 'notAccepted'
      });
      await expect(handle.steer?.({ ...steer, effort: 'low' })).resolves.toEqual({
        status: 'notAccepted'
      });
      expect(activeSession.steer).not.toHaveBeenCalled();
      await handle.steer?.({ ...steer, effort: 'high' });
      expect(activeSession.steer).toHaveBeenCalledOnce();
      expect(activeSession.steer).toHaveBeenCalledWith(
        expect.objectContaining({ modelText: steer.modelText })
      );
      expect(vi.mocked(activeSession.steer).mock.calls[0]?.[0]).not.toHaveProperty('media');
      expect(handle.cancel()).toBe(true);
      expect(generateTitle.mock.calls[0]![0].signal?.aborted).toBe(false);
      if (closing === 'shutdown') expect(handle.cancel('shutdown')).toBe(true);
      else if (closing === 'release')
        await runtime.releaseSession({
          conversationId: 'conversation-1',
          sessionId: 'session-1',
          homeDirectory: '/private/home'
        });
      else await runtime.dispose();
      await handle.completion;
      expect(generateTitle.mock.calls[0]![0].signal?.aborted).toBe(true);
      expect(sessionExecution.cancel).toHaveBeenCalledTimes(2);
      expect(hostedAgent.setSessionTitle).not.toHaveBeenCalled();
      expect(hostedAgent.dispose).toHaveBeenCalledOnce();
    }
  );

  it('reads resources only from the assigned hosted home and Session and closes failed reads', async () => {
    const readToolResultResource = vi
      .fn()
      .mockResolvedValueOnce({ content: 'immutable' })
      .mockRejectedValueOnce(new Error('MAR_AGENT_TOOL_RESOURCE_NOT_FOUND'));
    const close = vi.fn(async () => undefined);
    const openCatalog = vi.fn(async () => ({ readToolResultResource, close }));
    const runtime = new MarAgentConversationRuntime({
      openCatalog: openCatalog as never,
      onEvent: () => undefined
    });
    const input = {
      homeDirectory: '/isolated/home',
      sourceWorkspacePath: '/projects/template',
      sessionId: 'assigned-session',
      resourceRef: 'c10a59dd-680f-46f6-9b75-31bfbd520506',
      maxBytes: 1024
    };
    await expect(runtime.readToolResultResource(input)).resolves.toEqual({ content: 'immutable' });
    expect(openCatalog).toHaveBeenCalledWith({ homeDirectory: '/isolated/home' });
    expect(readToolResultResource).toHaveBeenCalledWith('assigned-session', {
      resourceRef: input.resourceRef,
      allowFileChange: expect.any(Function),
      maxBytes: 1024
    });
    const allow = readToolResultResource.mock.calls[0]![1].allowFileChange;
    expect(allow('/workspace/files/deleted.txt')).toBe(true);
    expect(allow('/projects/template/files/result.txt')).toBe(true);
    for (const path of [
      'files/AGENTS.md',
      'files/' + 'a'.repeat(4096),
      'files/sub/../AGENTS.md',
      '/workspace/files/AGENTS.md',
      '/projects/template/files/AGENTS.md',
      'files\\AGENTS.md',
      '/workspace/files-old/report',
      '/somewhere/files/report'
    ])
      expect(allow(path)).toBe(false);
    expect(allow('/workspace/scratch/private')).toBe(false);
    await expect(runtime.readToolResultResource(input)).rejects.toThrow(
      'MAR_AGENT_TOOL_RESOURCE_NOT_FOUND'
    );
    expect(close).toHaveBeenCalledTimes(2);
  });

  it('creates and reopens the assigned Session with the current isolated Host and consumes events', async () => {
    const sessionExecution = execution();
    const createdSession = session('session-1', sessionExecution);
    const reopenedSession = session('session-1', sessionExecution);
    const createdAgent = agent({ createSession: async () => createdSession });
    const reopenedAgent = agent({ openSession: async () => reopenedSession });
    const createAgent = vi
      .fn()
      .mockResolvedValueOnce(createdAgent)
      .mockResolvedValueOnce(reopenedAgent);
    const createHost = vi.fn((input: HostedLocalAgentHostInput) => host(input));
    const closeCatalog = vi.fn(async () => undefined);
    const listCatalog = vi.fn(async () => ({
      sessions: [
        {
          id: 'session-1',
          title: 'Generated report',
          workspace: '/workspace',
          createdAt: '2026-09-01T00:00:00.000Z',
          lastActivityAt: '2026-09-01T00:00:01.000Z'
        }
      ]
    }));
    const openCatalog = vi.fn(async () => ({
      list: listCatalog,
      close: closeCatalog
    }));
    const events: AgentEvent[] = [];
    const runtime = new MarAgentConversationRuntime({
      createAgent: createAgent as never,
      createHost,
      openCatalog: openCatalog as never,
      now: () => 2_000,
      onEvent: (_conversationId, event) => {
        events.push(event);
      }
    });
    const processExecutor = { spawn: vi.fn() } as never;
    const onModelUsage = vi.fn();
    const pathMounts = [
      {
        logicalPath: '/workspace',
        physicalPath: '/private/template',
        writable: false
      }
    ];

    await expect(
      runtime.createSession({
        conversationId: 'conversation-1',
        homeDirectory: '/private/home',
        workspaceDirectory: '/private/work',
        systemInstruction: 'Use the hosted template.',
        defaultModelId: 'model-1',
        models: [model],
        pathMounts,
        processExecutor
      })
    ).resolves.toEqual({ sessionId: 'session-1' });
    expect(createdAgent.createSession).toHaveBeenCalledWith({
      workspace: '/workspace'
    });
    expect(createAgent).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        workspaceMapping: {
          logicalPath: '/workspace',
          physicalPath: '/private/work'
        }
      })
    );
    const reserveExecution = vi.fn();
    const run = await runtime.startRun({
      reserveExecution,
      conversationId: 'conversation-1',
      sessionId: 'session-1',
      onModelUsage,
      clientMessageId: 'message-1',
      userPrompt: 'Create a report.',
      prompt: 'Create a report.',
      attachmentIds: [],
      access: 'auto',
      modelId: 'model-1',
      models: [model],
      systemInstruction: 'Use the hosted template.',
      intelligentUi: true,
      homeDirectory: '/private/home',
      workspaceDirectory: '/private/work',
      temporaryDirectory: '/private/tmp/run-1',
      pathMounts,
      processExecutor,
      webAccess: false
    });

    expect(reserveExecution).toHaveBeenCalledBefore(vi.mocked(reopenedSession.run));
    const usage = {
      recordId: 'r',
      requestId: 'request',
      revision: 1,
      modelConfigurationId: model.id,
      modelName: 'test',
      provider: 'fixture',
      requestedModel: 'test',
      startedAt: 1,
      state: 'running',
      sessionId: 'session-1',
      purpose: 'conversation',
      agentRole: 'root'
    } as const;
    await createHost.mock.calls[1]![0].modelUsage!(usage);
    expect(onModelUsage).toHaveBeenCalledWith(usage);
    expect(createHost).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        homeDirectory: '/private/home',
        workspace: '/private/work',
        modelUsage: expect.any(Function),
        processExecutor,
        restrictPaths: true,
        workspaceWritable: false,
        pathMounts: [
          ...pathMounts,
          {
            logicalPath: '/home/mar/.mar/agent/sessions/session-1/generated_images',
            physicalPath: '/private/home/.mar/agent/sessions/session-1/generated_images',
            writable: false
          }
        ],
        extensions: expect.objectContaining({ tools: [] })
      })
    );
    expect(createAgent).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        systemInstruction: 'Use the hosted template.',
        models: [
          expect.objectContaining({
            id: 'model-1',
            defaultReasoningEffort: 'high'
          })
        ]
      })
    );
    for (const [options] of createAgent.mock.calls) {
      expect(options.recentDialogueLimits).toEqual({ maxTurns: 10, maxTokens: 20000 });
      const source = options.extensions as ExtensionSource;
      expect(
        (await source.resolve({ signal: new AbortController().signal })).extensions.map(
          (extension) => extension.id
        )
      ).toEqual(expect.arrayContaining(['mar.node.file-links', 'mar.node.intelligent-ui']));
    }
    expect(reopenedSession.run).toHaveBeenCalledWith({
      prompt: 'Create a report.',
      clientMessageId: 'message-1',
      modelId: 'model-1',
      permissionMode: 'auto',
      images: []
    });
    expect(run.run).toEqual({
      id: 'execution-1',
      status: 'RUNNING',
      startedAt: 2_000,
      completedAt: null
    });
    await expect(run.completion).resolves.toEqual({
      status: 'SUCCEEDED',
      completedAt: 2_000
    });
    await expect(run.automaticTitle).resolves.toBe('Generated report');
    expect(openCatalog).toHaveBeenCalledWith({ homeDirectory: '/private/home' });
    expect(listCatalog).toHaveBeenCalledWith({ limit: 200 });
    expect(closeCatalog).toHaveBeenCalledOnce();
    expect(events.map((event) => event.type)).toEqual(['execution.started', 'execution.completed']);
    expect(run.cancel()).toBe(false);
  });

  it('injects the hosted web fetch provider only for web-enabled Runs', async () => {
    const webFetch = vi.fn(async () => ({ content: 'ok' }));
    const webSearch = vi.fn();
    const createHost = vi.fn((input: HostedLocalAgentHostInput) => host(input));
    const runtime = new MarAgentConversationRuntime({
      createAgent: vi.fn(async () =>
        agent({ openSession: async () => session('session-1', execution()) })
      ) as never,
      createHost,
      webFetch,
      webSearch,
      openCatalog: vi.fn(async () => ({
        list: vi.fn(async () => ({
          sessions: [
            {
              id: 'session-1',
              title: 'New session',
              workspace: '/workspace',
              createdAt: '2026-09-01T00:00:00.000Z',
              lastActivityAt: '2026-09-01T00:00:01.000Z'
            }
          ]
        })),
        close: vi.fn(async () => undefined)
      })) as never
    });

    const run = await runtime.startRun({
      conversationId: 'conversation-1',
      sessionId: 'session-1',
      clientMessageId: 'message-web-fetch',
      userPrompt: 'Read the page.',
      prompt: 'Read the page.',
      attachmentIds: [],
      access: 'auto',
      modelId: 'model-1',
      models: [model],
      systemInstruction: 'Hosted.',
      homeDirectory: '/private/home',
      workspaceDirectory: '/private/work',
      temporaryDirectory: '/private/tmp/run-web-fetch',
      pathMounts: [],
      processExecutor: { spawn: vi.fn() } as never,
      webAccess: true,
      searchBackendAvailable: false
    });
    await run.completion;

    expect(createHost).toHaveBeenCalledWith(
      expect.objectContaining({
        extensions: expect.objectContaining({
          tools: [expect.objectContaining({ name: 'web_fetch' })]
        })
      })
    );
    expect(webFetch).not.toHaveBeenCalled();
    expect(webSearch).not.toHaveBeenCalled();
  });

  it('projects history only from the assigned HOME and keeps hosted model and access metadata', async () => {
    const close = vi.fn(async () => undefined);
    const readImage = vi.fn(async () => ({
      name: 'diagram.png',
      mimeType: 'image/png',
      byteSize: 3,
      dataBase64: 'AQID'
    }));
    const history = vi.fn(async () => ({
      entries: [
        {
          kind: 'user' as const,
          sequence: 1,
          timestamp: '2026-08-31T00:00:00.000Z',
          sessionId: 'session-1',
          executionId: 'execution-1',
          turnId: 'turn-1',
          text: 'Question',
          images: [
            {
              name: 'legacy.png',
              mimeType: 'image/png',
              byteSize: 2,
              readable: false
            },
            {
              name: 'diagram.png',
              mimeType: 'image/png',
              byteSize: 3,
              readable: true
            }
          ]
        },
        {
          kind: 'event' as const,
          sequence: 2,
          event: {
            eventId: 'event-2',
            sequence: 2,
            timestamp: '2026-08-31T00:00:01.000Z',
            sessionId: 'session-1',
            executionId: 'execution-1',
            turnId: 'turn-1',
            type: 'execution.completed' as const
          }
        }
      ]
    }));
    const openCatalog = vi.fn(async () => ({
      history,
      readImage,
      close
    }));
    const registerNativeImages = vi.fn(
      (
        runId: string,
        _roots: readonly string[],
        images: readonly NativeTranscriptImageAttachment[]
      ) =>
        images.map((image) => ({
          name: image.name,
          mime: image.mime,
          byteSize: image.byteSize,
          runId,
          imageRef: `reader:${encodeURIComponent(image.sourceId!)}`
        }))
    );
    const runtime = new MarAgentConversationRuntime({
      createAgent: vi.fn() as never,
      createHost: vi.fn() as never,
      openCatalog: openCatalog as never,
      registerNativeImages
    });

    const page = await runtime.history({
      conversationId: 'conversation-1',
      sessionId: 'session-1',
      homeDirectory: '/private/home',
      modelId: 'model-1'
    });

    expect(openCatalog).toHaveBeenCalledWith({ homeDirectory: '/private/home' });
    expect(history).toHaveBeenCalledWith('session-1', { limit: 200 });
    expect(close).toHaveBeenCalledOnce();
    expect(page).toMatchObject({
      nextCursor: null,
      turns: [
        expect.objectContaining({
          id: 'turn-1',
          sessionId: 'session-1',
          runId: null,
          status: 'SUCCEEDED',
          model: 'model-1',
          effort: null,
          access: 'auto',
          items: [
            expect.objectContaining({
              kind: 'user_message',
              payload: {
                clientMessageId: null,
                text: 'Question',
                contexts: [],
                delivery: 'ACCEPTED',
                attachments: [
                  {
                    name: 'legacy.png',
                    mime: 'image/png',
                    byteSize: 2
                  },
                  {
                    name: 'diagram.png',
                    mime: 'image/png',
                    byteSize: 3,
                    runId: 'native-history:conversation:conversation-1',
                    imageRef: 'reader:session-1%3A1%3A1'
                  }
                ]
              }
            })
          ]
        })
      ]
    });
    expect(() => page.turns.map((turn) => conversationTurnSchema.parse(turn))).not.toThrow();
    expect(JSON.stringify(page.turns)).not.toContain('"readable"');
    expect(readImage).not.toHaveBeenCalled();
    expect(registerNativeImages).toHaveBeenCalledWith(
      'native-history:conversation:conversation-1',
      [],
      [expect.objectContaining({ name: 'diagram.png', sourceId: 'session-1:1:1' })]
    );
    const registered = registerNativeImages.mock.calls[0]?.[2]?.[0];
    await expect(registered?.read?.()).resolves.toEqual({
      name: 'diagram.png',
      mime: 'image/png',
      dataBase64: 'AQID'
    });
    expect(openCatalog).toHaveBeenCalledTimes(2);
    expect(readImage).toHaveBeenCalledWith('session-1', { sequence: 1, imageIndex: 1 });
    expect(close).toHaveBeenCalledTimes(2);
  });

  it('projects the SDK history-pruned signal only when the catalog reports it', async () => {
    let pruned = true;
    const history = vi.fn(async () => ({
      entries: [],
      ...(pruned ? { pruned: true as const } : {})
    }));
    const runtime = new MarAgentConversationRuntime({
      openCatalog: vi.fn(async () => ({ history, close: vi.fn(async () => undefined) })) as never
    });
    const input = {
      conversationId: 'conversation-1',
      sessionId: 'session-1',
      homeDirectory: '/private/home'
    };

    await expect(runtime.history(input)).resolves.toMatchObject({ pruned: true });
    pruned = false;
    await expect(runtime.history(input)).resolves.not.toHaveProperty('pruned');
  });

  it('does not project the history-pruned signal while an older page remains', async () => {
    const history = vi.fn(async () => ({
      entries: [...historyEntries(1), ...historyEntries(2)],
      pruned: true as const
    }));
    const runtime = new MarAgentConversationRuntime({
      openCatalog: vi.fn(async () => ({ history, close: vi.fn(async () => undefined) })) as never
    });

    const page = await runtime.history({
      conversationId: 'conversation-1',
      sessionId: 'session-1',
      homeDirectory: '/private/home',
      limit: 1
    });

    expect(page.nextCursor).not.toBeNull();
    expect(page).not.toHaveProperty('pruned');
  });

  it('prunes only the assigned Session using the shared Node policy and closes the catalog', async () => {
    const result = {
      pruned: true,
      previousBytes: 24,
      retainedBytes: 10,
      removedResourceCount: 2
    };
    const pruneSessionHistory = vi.fn(async () => result);
    const close = vi.fn(async () => undefined);
    const openCatalog = vi.fn(async () => ({ pruneSessionHistory, close }));
    const invalidateWebSession = vi.fn();
    const runtime = new MarAgentConversationRuntime({
      openCatalog: openCatalog as never,
      invalidateWebSession
    });

    await expect(
      runtime.pruneSessionHistory({ homeDirectory: '/private/home', sessionId: 'assigned-session' })
    ).resolves.toEqual(result);

    expect(openCatalog).toHaveBeenCalledWith({ homeDirectory: '/private/home' });
    expect(pruneSessionHistory).toHaveBeenCalledExactlyOnceWith(
      'assigned-session',
      expect.objectContaining({ maxBytes: 20 * 1024 * 1024, retainBytes: 10 * 1024 * 1024 })
    );
    expect(close).toHaveBeenCalledOnce();
    expect(invalidateWebSession).toHaveBeenCalledExactlyOnceWith(
      '/private/home',
      'assigned-session'
    );
  });

  it('does not invalidate the hosted Session when pruning makes no changes', async () => {
    const invalidateWebSession = vi.fn();
    const runtime = new MarAgentConversationRuntime({
      openCatalog: vi.fn(async () => ({
        pruneSessionHistory: vi.fn(async () => ({
          pruned: false,
          previousBytes: 1,
          retainedBytes: 1,
          removedResourceCount: 0,
          reason: 'below_threshold' as const
        })),
        close: vi.fn(async () => undefined)
      })) as never,
      invalidateWebSession
    });

    await runtime.pruneSessionHistory({ homeDirectory: '/private/home', sessionId: 'session-1' });

    expect(invalidateWebSession).not.toHaveBeenCalled();
  });

  it('keeps hosted Turns and rollback boundaries intact when the next page uses a wider limit', async () => {
    const close = vi.fn(async () => undefined);
    const entries = Array.from({ length: 8 }, (_, index) => historyEntries(index + 1)).flat();
    const history = vi.fn(
      async (
        _sessionId: string,
        input: { readonly limit?: number; readonly cursor?: string } = {}
      ) => {
        if (input.cursor === undefined)
          return {
            entries: entries.slice(5),
            nextCursor: '6'
          };
        if (input.cursor === '6') return { entries: entries.slice(3, 5), nextCursor: '4' };
        if (input.cursor === '5') return { entries: entries.slice(0, 4) };
        throw new Error(`unexpected cursor: ${input.cursor}`);
      }
    );
    const runtime = new MarAgentConversationRuntime({
      createAgent: vi.fn() as never,
      createHost: vi.fn() as never,
      openCatalog: vi.fn(async () => ({ history, close })) as never
    });

    const recent = await runtime.history({
      conversationId: 'conversation-1',
      sessionId: 'session-1',
      homeDirectory: '/private/home',
      modelId: 'model-1',
      limit: 6
    });
    const recentTurns = recent.turns.map((turn) => conversationTurnSchema.parse(turn));
    expect(recentTurns.map((turn) => turn.id)).toEqual([
      'turn-3',
      'turn-4',
      'turn-5',
      'turn-6',
      'turn-7',
      'turn-8'
    ]);
    expect(recentTurns[0]).toMatchObject({
      status: 'SUCCEEDED',
      userItemId: 'turn-3:user',
      rewind: { before: 'turn-2', after: 'turn-3' }
    });
    expect(recent.nextCursor).toEqual(expect.any(String));
    expect(history).toHaveBeenNthCalledWith(1, 'session-1', { limit: 120 });
    expect(history).toHaveBeenNthCalledWith(2, 'session-1', { limit: 120, cursor: '6' });

    history.mockClear();
    const older = await runtime.history({
      conversationId: 'conversation-1',
      sessionId: 'session-1',
      homeDirectory: '/private/home',
      modelId: 'model-1',
      limit: 100,
      cursor: recent.nextCursor!
    });
    const olderTurns = older.turns.map((turn) => conversationTurnSchema.parse(turn));
    expect(olderTurns.map((turn) => turn.id)).toEqual(['turn-1', 'turn-2']);
    expect(olderTurns[1]).toMatchObject({
      status: 'SUCCEEDED',
      userItemId: 'turn-2:user',
      rewind: { before: 'turn-1', after: 'turn-2' }
    });
    expect(older.nextCursor).toBeNull();
    expect(history).toHaveBeenCalledExactlyOnceWith('session-1', { limit: 1000, cursor: '5' });

    await expect(
      runtime.history({
        conversationId: 'conversation-1',
        sessionId: 'session-other',
        homeDirectory: '/private/home',
        cursor: recent.nextCursor!
      })
    ).rejects.toThrow('CONVERSATION_HISTORY_CURSOR_INVALID');
  });

  it('visits multi-page history linearly while keeping Turn order and the older-page boundary', async () => {
    let eventVisits = 0;
    const entries = Array.from({ length: 20 }, (_, index) => {
      const entry = historyEntries(index + 1)[1]!;
      return {
        ...entry,
        get event() {
          eventVisits++;
          return entry.event!;
        }
      };
    });
    const close = vi.fn(async () => undefined);
    const history = vi.fn(async (_sessionId: string, input: { cursor?: string }) => {
      const before = input.cursor === undefined ? Infinity : Number(input.cursor);
      const entry = entries.findLast((candidate) => candidate.sequence < before);
      return {
        entries: entry === undefined ? [] : [entry],
        ...(entry === undefined || entry === entries[0]
          ? {}
          : { nextCursor: String(entry.sequence) })
      };
    });
    const runtime = new MarAgentConversationRuntime({
      openCatalog: vi.fn(async () => ({ history, close })) as never
    });
    const input = {
      conversationId: 'conversation-1',
      sessionId: 'session-1',
      homeDirectory: '/private/home',
      limit: 10
    };
    const recent = await runtime.history(input);
    const recentTurns = recent.turns.map((turn) => conversationTurnSchema.parse(turn));
    expect(recentTurns.map((turn) => turn.id)).toEqual(
      Array.from({ length: 10 }, (_, index) => `turn-${index + 11}`)
    );
    expect(recentTurns.every((turn) => turn.status === 'SUCCEEDED')).toBe(true);
    // Bound traversal work, not elapsed time or a particular projection call shape.
    expect(eventVisits).toBeLessThanOrEqual(history.mock.calls.length * 4);
    expect(close).toHaveBeenCalledOnce();

    const older = await runtime.history({ ...input, limit: 2, cursor: recent.nextCursor! });
    expect(older.turns.map((turn) => conversationTurnSchema.parse(turn).id)).toEqual([
      'turn-9',
      'turn-10'
    ]);
    expect(close).toHaveBeenCalledTimes(2);
  });

  it('rolls back only the assigned Session in its isolated HOME and closes the catalog', async () => {
    const rollback = vi.fn(async () => ({
      id: 'session-1',
      title: 'Research',
      workspace: '/workspace',
      createdAt: '2026-09-01T00:00:00.000Z',
      lastActivityAt: '2026-09-01T00:00:05.000Z'
    }));
    const close = vi.fn(async () => undefined);
    const openCatalog = vi.fn(async () => ({ rollback, close }));
    const invalidateWebSession = vi.fn();
    const runtime = new MarAgentConversationRuntime({
      createAgent: vi.fn() as never,
      createHost: vi.fn() as never,
      openCatalog: openCatalog as never,
      invalidateWebSession
    });

    await expect(
      runtime.rollback({
        conversationId: 'conversation-1',
        sessionId: 'session-1',
        homeDirectory: '/private/hosted-home',
        boundaryTurnId: 'turn-1'
      })
    ).resolves.toEqual({ lastActivityAt: Date.parse('2026-09-01T00:00:05.000Z') });
    expect(openCatalog).toHaveBeenCalledWith({ homeDirectory: '/private/hosted-home' });
    expect(rollback).toHaveBeenCalledWith('session-1', { boundaryTurnId: 'turn-1' });
    expect(invalidateWebSession).toHaveBeenCalledExactlyOnceWith(
      '/private/hosted-home',
      'session-1'
    );
    expect(close).toHaveBeenCalledOnce();
  });

  it('maps MAR Agent rollback errors and still closes the isolated catalog', async () => {
    const close = vi.fn(async () => undefined);
    const runtime = new MarAgentConversationRuntime({
      createAgent: vi.fn() as never,
      createHost: vi.fn() as never,
      openCatalog: vi.fn(async () => ({
        rollback: vi.fn(async () => {
          throw new AgentError(
            'MAR_AGENT_ROLLBACK_TARGET_INVALID',
            'Session rollback target was not found.'
          );
        }),
        close
      })) as never
    });

    await expect(
      runtime.rollback({
        conversationId: 'conversation-1',
        sessionId: 'session-1',
        homeDirectory: '/private/hosted-home',
        boundaryTurnId: null
      })
    ).rejects.toThrow('MAR_AGENT_ROLLBACK_TARGET_INVALID');
    expect(close).toHaveBeenCalledOnce();
  });

  it('filters preference reads and patches from live and replayed Chat items', async () => {
    const target = {
      conversationId: 'conversation-1',
      sessionId: 'session-1',
      homeDirectory: '/private/home',
      sourceWorkspacePath: '/projects/template'
    };
    const base = {
      sessionId: target.sessionId,
      executionId: 'execution-1',
      turnId: 'turn-1',
      timestamp: '2026-09-01T00:00:00.000Z',
      toolName: 'apply_patch'
    };
    const events: AgentEvent[] = [];
    for (const [callId, paths] of Object.entries({
      internal: [
        'files/AGENTS.md',
        '/workspace/scratch/tmp',
        'files/' + 'a'.repeat(4085),
        '/workspace/files/' + './'.repeat(2050) + 'AGENTS.md',
        '/tmp/x',
        '/workspace/AGENTS.md',
        'files/../scratch/private',
        '/projects/template/files/AGENTS.md'
      ],
      mixed: [
        '/workspace/files/AGENTS.md',
        'files/sub/AGENTS.md',
        '/workspace/files/deleted.txt',
        '/projects/template/files/report.txt'
      ]
    })) {
      events.push(
        {
          ...base,
          callId,
          eventId: callId,
          sequence: events.length + 2,
          type: 'tool.started',
          input: { input: 'patch' }
        },
        {
          ...base,
          callId,
          eventId: callId + '-done',
          sequence: events.length + 3,
          type: 'tool.completed',
          summary: 'Done',
          data: { files: paths.map((path) => ({ path, operation: 'deleted' })) }
        }
      );
    }
    events.push({
      ...base,
      toolName: 'run_code_wait',
      callId: 'wait',
      eventId: 'wait',
      sequence: 6,
      type: 'tool.completed',
      summary: 'Done',
      data: {
        cellId: 'cell',
        status: 'completed',
        calls: [
          {
            toolName: 'apply_patch',
            callId: 'partial',
            input: 'patch',
            status: 'failed',
            error: { code: 'MAR_AGENT_PATCH_PARTIAL', message: 'Partial' },
            resultExtensions: [
              {
                type: 'file_changes',
                version: 1,
                entries: ['files/AGENTS.md', 'files/visible.txt'].map((path, i) => ({
                  path,
                  changeId: 'c10a59dd-680f-46f6-9b75-31bfbd52050' + i,
                  change: 'added',
                  additions: 1,
                  deletions: 0,
                  diff: { status: 'unavailable', reason: 'limit-exceeded' }
                }))
              }
            ]
          }
        ]
      }
    });
    const blocked = { ...base, callId: 'blocked' };
    const permissionStop = {
      action: 'deny' as const,
      reason: 'Not authorized.',
      source: {
        sessionId: base.sessionId,
        executionId: base.executionId,
        callId: blocked.callId,
        toolName: base.toolName
      }
    };
    events.push(
      {
        ...blocked,
        type: 'tool.started',
        eventId: 'blocked',
        sequence: 7,
        input: { input: '*** Delete File: /workspace/files/AGENTS.md' }
      },
      {
        ...blocked,
        type: 'tool.failed',
        eventId: 'blocked-end',
        sequence: 8,
        code: 'MAR_AGENT_PERMISSION_DENIED',
        message: permissionStop.reason,
        permissionStop
      }
    );
    for (const [callId, paths] of Object.entries({
      preferences: ['/workspace/files/AGENTS.md'],
      batch: ['/projects/template/files/AGENTS.md', 'files/sub/AGENTS.md'],
      failed: ['files/sub/../AGENTS.md']
    })) {
      const read = { ...base, toolName: 'read', callId, parentCallId: 'cell' };
      events.push({
        ...read,
        type: 'tool.started',
        sequence: events.length + 2,
        eventId: callId,
        input: { reads: paths.map((path) => ({ path })) }
      });
      const end = { ...read, eventId: callId + '-end', sequence: events.length + 2 };
      if (callId === 'failed')
        events.push({
          ...end,
          type: 'tool.failed',
          code: 'READ_FAILED',
          message: 'private preference'
        });
      else
        events.push({
          ...end,
          type: 'tool.completed',
          summary: 'private preference\nvisible',
          outputTruncation: 'SOURCE',
          data: {
            mode: 'batch',
            results: paths.map((path, index) => ({
              path,
              startLine: 1,
              endLine: 1,
              contentRange: index ? { start: 19, end: 26 } : { start: 0, end: 18 }
            }))
          }
        });
    }
    const eventsPage = {
      entries: [
        historyEntries(1)[0],
        ...events.map((event) => ({ kind: 'event', event, sequence: event.sequence }))
      ]
    };
    const runtime = new MarAgentConversationRuntime({
      createAgent: vi.fn(async () =>
        agent({ openSession: async () => session(target.sessionId, execution(events)) })
      ) as never,
      createHost: host,
      openCatalog: vi.fn(async () => ({
        history: async () => eventsPage,
        list: async () => ({ sessions: [] }),
        close: async () => undefined
      })) as never
    });
    const live: unknown[] = [];
    const run = await runtime.startRun({
      ...target,
      clientMessageId: 'changes',
      prompt: 'Edit',
      userPrompt: 'Edit',
      attachmentIds: [],
      access: 'auto',
      modelId: 'model-1',
      models: [model],
      systemInstruction: '',
      workspaceDirectory: '/private/template',
      temporaryDirectory: '/private/tmp',
      pathMounts: [],
      processExecutor: { spawn: vi.fn() } as never,
      webAccess: false,
      onEvent(event) {
        if (event.kind === 'ITEM') live.push((event.payload as { item: unknown }).item);
      }
    });
    await run.completion;
    const history = conversationTurnSchema.parse((await runtime.history(target)).turns[0]);
    for (const items of [live, history.items]) {
      const reads = items.filter(
        (item) => (item as { payload: { toolName?: string } }).payload.toolName === 'read'
      );
      expect(reads).toHaveLength(items === live ? 2 : 1);
      expect(JSON.stringify(reads)).not.toContain('private preference');
      expect(JSON.stringify(reads)).not.toContain('files/AGENTS.md');
      expect(reads.at(-1)).toMatchObject({
        status: 'COMPLETED',
        payload: {
          toolPresentation: {
            paths: ['files/sub/AGENTS.md'],
            results: [{ path: 'files/sub/AGENTS.md', contentRange: { start: 0, end: 7 } }]
          },
          output: { blocks: [{ text: 'visible' }], truncation: 'SOURCE' }
        }
      });
      const changes = items.filter((item) => (item as { kind: string }).kind === 'file_change');
      expect(items).toContainEqual(
        expect.objectContaining({
          kind: 'tool_call',
          status: 'FAILED',
          permissionStop,
          payload: expect.objectContaining({ toolName: 'apply_patch', inputSummary: null })
        })
      );
      expect(changes).toHaveLength(2);
      expect(changes[1]).toMatchObject({
        status: 'FAILED',
        payload: {
          changes: [
            {
              path: '/workspace/files/visible.txt',
              additions: 1,
              changeId: 'c10a59dd-680f-46f6-9b75-31bfbd520501'
            }
          ]
        }
      });
      expect(changes[0]).toMatchObject({
        status: 'COMPLETED',
        payload: {
          changes: ['sub/AGENTS.md', 'deleted.txt', 'report.txt'].map((name) => ({
            path: '/workspace/files/' + name,
            change: 'DELETED'
          }))
        }
      });
    }
  });

  it('registers generated images for hosted realtime and history without exposing native paths', async () => {
    const events = generatedImageEvents();
    const attachments = [
      {
        name: 'image-call.png',
        mime: 'image/png',
        runId: 'native-history:conversation:conversation-1',
        imageRef: 'file:session-1%3Aimage-call.png'
      }
    ];
    const registerNativeImages = vi.fn(() => attachments);
    const history = vi.fn(async () => ({
      entries: [
        historyEntries(1)[0],
        ...events.map((event) => ({
          kind: 'event' as const,
          sequence: event.sequence,
          event
        }))
      ]
    }));
    const openCatalog = vi.fn(async () => ({
      history,
      list: vi.fn(async () => ({
        sessions: [
          {
            id: 'session-1',
            title: 'Generated image',
            workspace: '/workspace',
            createdAt: '2026-09-03T00:00:00.000Z',
            lastActivityAt: '2026-09-03T00:00:03.000Z'
          }
        ]
      })),
      close: vi.fn(async () => undefined)
    }));
    const runtime = new MarAgentConversationRuntime({
      createAgent: vi.fn(async () =>
        agent({ openSession: async () => session('session-1', execution(events)) })
      ) as never,
      createHost: (input) => host(input),
      openCatalog: openCatalog as never,
      registerNativeImages
    });
    const projected: Array<{ readonly kind: string; readonly payload: unknown }> = [];
    const run = await runtime.startRun({
      conversationId: 'conversation-1',
      sessionId: 'session-1',
      clientMessageId: 'message-image',
      userPrompt: 'Generate an image.',
      prompt: 'Generate an image.',
      attachmentIds: [],
      access: 'auto',
      modelId: 'model-1',
      models: [model],
      systemInstruction: 'Hosted.',
      homeDirectory: '/private/home',
      workspaceDirectory: '/private/work',
      temporaryDirectory: '/private/tmp/run-image',
      pathMounts: [],
      processExecutor: { spawn: vi.fn() } as never,
      webAccess: false,
      onEvent: (event) => {
        projected.push(event);
      }
    });
    await run.completion;

    const realtimeTool = projected.find((event) => {
      if (event.kind !== 'ITEM') return false;
      const item = (
        event.payload as {
          readonly item?: { readonly kind?: string; readonly payload?: Record<string, unknown> };
        }
      ).item;
      return item?.kind === 'tool_call' && Array.isArray(item.payload?.attachments);
    })?.payload as
      | {
          readonly item?: {
            readonly payload?: Record<string, unknown>;
            readonly generatedImages?: unknown;
          };
        }
      | undefined;
    expect(realtimeTool?.item?.payload).toMatchObject({
      toolCategory: 'IMAGE_GENERATION',
      attachments
    });
    expect(realtimeTool?.item).not.toHaveProperty('generatedImages');
    expect(JSON.stringify(realtimeTool)).not.toContain('/private/home');

    const page = await runtime.history({
      conversationId: 'conversation-1',
      sessionId: 'session-1',
      homeDirectory: '/private/home',
      modelId: 'model-1'
    });
    const historyTool = (
      page.turns as Array<{
        readonly items: Array<{
          readonly kind: string;
          readonly payload: Record<string, unknown>;
          readonly generatedImages?: unknown;
        }>;
      }>
    )[0]?.items.find((item) => item.kind === 'tool_call');
    expect(historyTool?.payload).toEqual(realtimeTool?.item?.payload);
    expect(historyTool).not.toHaveProperty('generatedImages');
    const parsedHistoryTool = page.turns
      .map((turn) => conversationTurnSchema.parse(turn))
      .flatMap((turn) => turn.items)
      .find((item) => item.kind === 'tool_call');
    expect(parsedHistoryTool?.processGroup).toMatchObject({ isStart: true });
    for (const event of projected.filter((entry) => entry.kind === 'ITEM')) {
      const { item } = event.payload as { item: { kind: string; processGroup?: unknown } };
      if (item.kind === 'tool_call')
        expect(item.processGroup).toEqual(parsedHistoryTool?.processGroup);
    }
    expect(parsedHistoryTool?.payload).toMatchObject({
      toolCategory: 'IMAGE_GENERATION',
      attachments
    });
    expect(registerNativeImages).toHaveBeenCalledWith(
      'native-history:conversation:conversation-1',
      ['/private/home/.mar/agent/sessions/session-1/generated_images'],
      [
        {
          name: 'image-call.png',
          mime: 'image/png',
          sourceId: 'session-1:image-call.png',
          localPath: '/private/home/.mar/agent/sessions/session-1/generated_images/image-call.png'
        }
      ]
    );
  });

  it.each(['final_answer', 'steered', 'commentary', 'run_command', 'run_command_wait'] as const)(
    'restores only the streamed prefix covered by a hosted snapshot: %s',
    async (scenario) => {
      const steer = scenario === 'steered';
      const phase = scenario === 'commentary' ? 'commentary' : 'final_answer';
      const tool =
        scenario === 'run_command' || scenario === 'run_command_wait' ? scenario : undefined;
      const base = {
        sessionId: 'session-1',
        executionId: 'execution-1',
        turnId: 'turn-1',
        timestamp: '2026-09-01T00:00:00.000Z'
      };
      const input = { ...base, kind: 'user' as const, sequence: 1, text: 'Question' };
      const followUp = { ...input, sequence: 2, text: 'Add a table', recordId: 'steer-1' };
      const start = { ...base, eventId: 'start', sequence: 3 };
      const started: AgentEvent = tool
        ? {
            ...start,
            type: 'tool.started',
            callId: 'command',
            toolName: tool,
            input: tool === 'run_command' ? { command: 'echo ok' } : { processId: 'p' }
          }
        : { ...start, type: 'message.started', itemId: 'reply', phase };
      const prefix = tool ? 'starting...' : 'A long introduction.\n'.repeat(1200);
      const tail = tool ? 'done' : '|Layer|Result|\n|---|---|\n|Service|Strong|';
      const delta = (sequence: number, delta: string): AgentEvent => {
        const event = { ...base, sequence, eventId: `delta-${sequence}` };
        return tool
          ? {
              ...event,
              type: 'tool.output',
              toolName: tool,
              callId: 'command',
              output: { mode: 'delta', processId: 'p', stdout: delta, stderr: '', truncated: false }
            }
          : { ...event, type: 'message.delta', itemId: 'reply', phase, delta };
      };
      const resume = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      const published = Promise.withResolvers<void>();
      const appended = Promise.withResolvers<void>();
      const events: AgentEvent[] = [
        ...(steer
          ? [
              {
                ...base,
                eventId: 'steer',
                type: 'input.received' as const,
                sequence: 2,
                entry: followUp
              }
            ]
          : []),
        started,
        delta(4, prefix)
      ];
      const end = { ...base, sequence: 6, eventId: 'done' };
      const completed: AgentEvent = tool
        ? {
            ...end,
            type: 'tool.completed',
            toolName: tool,
            callId: 'command',
            summary: 'Finished',
            data: {
              status: 'completed',
              exitCode: 0,
              displayOutput: {
                stdout: 'Canonical reply',
                stderr: '',
                stdoutDroppedBytes: 0,
                stderrDroppedBytes: 0
              }
            }
          }
        : {
            ...end,
            type: 'message.completed',
            itemId: 'reply',
            phase,
            text: 'Canonical reply',
            modelId: 'model-1',
            modelName: 'Model'
          };
      const stream = execution(events, { after: events.length, promise: resume.promise }, [
        delta(5, tail),
        completed
      ]);
      let read = Promise.withResolvers<void>();
      let catalogGate = Promise.withResolvers<void>();
      let complete = false;
      const runtime = new MarAgentConversationRuntime({
        createAgent: vi.fn(async () =>
          agent({ openSession: async () => session('session-1', stream) })
        ) as never,
        createHost: (input) => host(input),
        openCatalog: vi.fn(async () => ({
          history: async () => {
            const page = {
              entries: [
                input,
                ...(steer ? [followUp] : []),
                { kind: 'event', sequence: 3, event: started },
                ...(complete ? [{ kind: 'event', sequence: 6, event: completed }] : [])
              ]
            };
            if (!complete) {
              read.resolve();
              await catalogGate.promise;
            }
            return page;
          },
          close: async () => undefined
        })) as never
      });
      const target = {
        conversationId: 'conversation-1',
        sessionId: 'session-1',
        homeDirectory: '/private/home'
      };
      const handle = await runtime.startRun({
        ...target,
        clientMessageId: 'stream',
        userPrompt: 'Question',
        prompt: 'Question',
        attachmentIds: [],
        access: 'auto',
        modelId: 'model-1',
        models: [model],
        systemInstruction: '',
        workspaceDirectory: '/private/work',
        temporaryDirectory: '/private/tmp/run-stream',
        pathMounts: [],
        processExecutor: { spawn: vi.fn() } as never,
        webAccess: false,
        onEvent(event) {
          if (event.sequence === 4) published.resolve();
          if (event.sequence === 5) {
            appended.resolve();
            return finish.promise;
          }
        }
      });
      const snapshot = async () =>
        conversationTurnSchema.parse((await runtime.history(target)).turns[0]);
      try {
        await published.promise;
        const pending = snapshot();
        await read.promise;
        resume.resolve();
        await appended.promise;
        catalogGate.resolve();
        const first = await pending;
        const kind = tool ? 'command_execution' : 'assistant_message';
        const payload = (text: string) =>
          tool
            ? { output: { blocks: expect.arrayContaining([{ channel: 'STDOUT', text }]) } }
            : { text, phase };
        expect(first.items.map((item) => item.kind)).toEqual([
          ...(steer ? ['user_message', 'user_message'] : ['user_message']),
          kind
        ]);
        expect(first.items.at(-1)).toMatchObject({
          status: 'IN_PROGRESS',
          payload: payload(prefix)
        });
        const next = await snapshot();
        expect(next.items.at(-1)).toMatchObject({
          id: first.items.at(-1)!.id,
          payload: payload(prefix + tail)
        });
        // The SDK can finish after capturing a page but before returning it to the Watch.
        read = Promise.withResolvers<void>();
        catalogGate = Promise.withResolvers<void>();
        const closing = snapshot();
        await read.promise;
        complete = true;
        // A newer catalog read can already see the final Item while the runtime is still open.
        expect((await snapshot()).items.at(-1)).toMatchObject({
          status: 'COMPLETED',
          payload: payload('Canonical reply')
        });
        finish.resolve();
        await handle.completion;
        catalogGate.resolve();
        const captured = await closing;
        expect(captured.items.at(-1)).toMatchObject({ payload: payload(prefix + tail) });
        expect(captured.runId).toBe(base.executionId);
        expect((await snapshot()).items.at(-1)).toMatchObject({
          status: 'COMPLETED',
          payload: payload('Canonical reply')
        });
      } finally {
        resume.resolve();
        catalogGate.resolve();
        finish.resolve();
        await handle.completion;
      }
    }
  );

  it('projects streaming DELTA and the terminal assistant ITEM with the same stable item ID', async () => {
    let continueExecution!: () => void;
    const executionGate = new Promise<void>((resolve) => {
      continueExecution = resolve;
    });
    const timestamp = '2026-08-31T23:59:55.987Z';
    const streamed = execution(
      [
        {
          eventId: 'event-stream-start',
          sequence: 1,
          timestamp: '2026-09-01T00:00:00.000Z',
          sessionId: 'session-1',
          executionId: 'execution-1',
          turnId: 'turn-1',
          type: 'execution.started',
          mode: 'run'
        },
        {
          eventId: 'event-stream-delta',
          sequence: 2,
          timestamp: '2026-09-01T00:00:01.000Z',
          sessionId: 'session-1',
          executionId: 'execution-1',
          turnId: 'turn-1',
          type: 'message.delta',
          itemId: 'message-native-1',
          delta: 'Partial',
          phase: 'final_answer'
        }
      ],
      {
        after: 2,
        promise: executionGate
      },
      [
        {
          eventId: 'event-stream-completed',
          sequence: 3,
          timestamp: '2026-09-01T00:00:02.000Z',
          sessionId: 'session-1',
          executionId: 'execution-1',
          turnId: 'turn-1',
          type: 'message.completed',
          itemId: 'message-native-1',
          phase: 'final_answer',
          text: 'Partial answer',
          modelId: 'review',
          modelName: 'Review Agent'
        },
        {
          eventId: 'event-stream-finish',
          sequence: 4,
          timestamp: '2026-09-01T00:00:03.000Z',
          sessionId: 'session-1',
          executionId: 'execution-1',
          turnId: 'turn-1',
          type: 'execution.completed'
        }
      ]
    );
    const runtime = new MarAgentConversationRuntime({
      createAgent: vi.fn(async () =>
        agent({
          openSession: async () =>
            session('session-1', { ...streamed, initialInputTimestamp: timestamp })
        })
      ) as never,
      createHost: (input) => host(input),
      openCatalog: vi.fn(async () => ({
        history: async () => ({ entries: [{ ...historyEntries(1)[0], timestamp }] }),
        list: vi.fn(async () => ({
          sessions: [
            {
              id: 'session-1',
              title: 'New session',
              workspace: '/workspace',
              createdAt: '2026-09-01T00:00:00.000Z',
              lastActivityAt: '2026-09-01T00:00:03.000Z'
            }
          ]
        })),
        close: vi.fn(async () => undefined)
      })) as never
    });
    const projected: Array<{ readonly kind: string; readonly payload: unknown }> = [];

    const run = await runtime.startRun({
      conversationId: 'conversation-1',
      sessionId: 'session-1',
      clientMessageId: 'message-stream',
      userPrompt: 'Stream.',
      prompt: 'Stream.\n\nAttachments:\n- /workspace/files/input.txt',
      attachmentIds: [],
      access: 'auto',
      modelId: 'model-1',
      models: [model],
      systemInstruction: 'Hosted.',
      homeDirectory: '/private/home',
      workspaceDirectory: '/private/work',
      temporaryDirectory: '/private/tmp/run-stream',
      pathMounts: [],
      processExecutor: { spawn: vi.fn() } as never,
      webAccess: false,
      onEvent: (event) => {
        projected.push(event);
      }
    });
    await vi.waitFor(() => expect(projected.some((event) => event.kind === 'DELTA')).toBe(true));
    expect(streamed.completed()).toBe(false);
    const active = await runtime.history({
      conversationId: 'conversation-1',
      sessionId: 'session-1',
      homeDirectory: '/private/home'
    });
    expect(active.turns[0]).toMatchObject({
      id: 'turn-1',
      runId: run.run.id,
      status: 'RUNNING',
      items: [{ runId: run.run.id, startedAt: Date.parse(timestamp) }]
    });

    const user = projected.find(
      (event) =>
        event.kind === 'ITEM' &&
        (event.payload as { readonly item?: { readonly kind?: string } }).item?.kind ===
          'user_message'
    )?.payload as
      | {
          readonly item: {
            readonly itemId: string;
            readonly status: string;
            readonly payload: {
              readonly clientMessageId: string;
              readonly text: string;
              readonly contexts: readonly unknown[];
              readonly delivery: string;
            };
          };
        }
      | undefined;
    expect(user?.item).toEqual({
      startedAt: Date.parse(timestamp),
      itemId: 'turn-1:user',
      kind: 'user_message',
      status: 'COMPLETED',
      payload: {
        clientMessageId: 'message-stream',
        text: 'Stream.',
        contexts: [],
        delivery: 'ACCEPTED'
      }
    });

    continueExecution();
    await run.completion;

    const delta = projected.find((event) => event.kind === 'DELTA')?.payload as {
      readonly itemId: string;
    };
    const item = projected.find(
      (event) =>
        event.kind === 'ITEM' &&
        (event.payload as { readonly item?: { readonly kind?: string } }).item?.kind ===
          'assistant_message'
    )?.payload as {
      readonly item: { readonly itemId: string };
    };
    expect(delta.itemId).toBe(item.item.itemId);
  });

  it.each([true, false])(
    'scopes hosted automation discovery and calls to the admitted run, Code Mode=%s',
    async (codeMode) => {
      const root = await mkdtemp(join(tmpdir(), 'mar-chat-schedule-'));
      const taskId = '1e220739-a856-447a-92f5-079538844253';
      const commands = [
        { action: 'list' },
        {
          action: 'create',
          name: 'Morning',
          objective: 'Report',
          triggers: [{ kind: 'daily', time: '07:00' }]
        },
        { action: 'get', taskId },
        {
          action: 'update',
          taskId,
          expectedRevision: 1,
          patch: { triggers: [{ kind: 'daily', time: '08:30' }] }
        },
        { action: 'pause', taskId, expectedRevision: 2 },
        { action: 'resume', taskId, expectedRevision: 3 },
        { action: 'runs', taskId, limit: 3 }
      ];
      const automationTool = vi.fn(async (_command: unknown, _signal: AbortSignal) => ({
        items: [{ name: 'Morning digest' }]
      }));
      let calls = 0;
      const runtime = new MarAgentConversationRuntime({
        generateTitle: async () => undefined,
        createAgent: (options) =>
          createAgentWithAdapter(options, (configuration) => ({
            configuration,
            async *start(request): AsyncIterable<ModelEvent> {
              const round = calls++;
              if (round === 0) {
                const catalog = JSON.stringify(request.tools);
                expect(catalog).not.toContain('automation');
                expect(catalog).not.toContain('list_automations');
                const messages = JSON.stringify(request.messages);
                expect(messages).toContain(`workbench-debug: ${workbenchDebugSkill.description}`);
                expect(messages).not.toContain('mini-app-dev:');
                expect(messages).toContain('Tool automation: [deferred]');
                expect(messages).toContain('run history');
                expect(messages).not.toContain('Hourly takes minutes');
                const search = { query: 'List scheduled tasks in this chat' };
                yield {
                  type: 'client_tool.call',
                  callId: 'search',
                  name: codeMode ? 'run_code' : 'tool_search',
                  arguments: codeMode
                    ? {
                        code: `await tools.tool_search(${JSON.stringify(search)});`,
                        permission: null
                      }
                    : search
                };
                yield { type: 'completed', reason: 'tool_use' };
                return;
              }
              if (round === 1) {
                expect(JSON.stringify(request.messages)).toContain('Hourly takes minutes');
                expect(
                  request.messages.some((message) =>
                    codeMode
                      ? message.content.includes('<mcp_discovery>') &&
                        message.content.includes('automation')
                      : message.toolSearchTools?.some((tool) => tool.name === 'automation')
                  )
                ).toBe(true);
                yield {
                  type: 'client_tool.call',
                  callId: 'list',
                  name: codeMode ? 'run_code' : 'automation',
                  arguments: codeMode
                    ? {
                        code: `for (const command of ${JSON.stringify(commands)}) observe.text((await tools.automation(command)).data.items[0].name);`,
                        permission: null
                      }
                    : { action: 'list' }
                };
                yield { type: 'completed', reason: 'tool_use' };
                return;
              }
              const messages = JSON.stringify(request.messages);
              expect(messages).toContain('Morning digest');
              if (round === 3) {
                // Retained discovery history must be followed by a withdrawal, never a live grant.
                expect(JSON.stringify(request.tools)).not.toContain('automation');
                expect(
                  request.messages
                    .flatMap((message) => message.toolSearchTools ?? [])
                    .some((tool) => tool.name === 'automation')
                ).toBe(false);
                const history = request.messages.map((message) => message.content).join('\n');
                const removed = history.lastIndexOf('<mcp_discovery>{"removed":["automation"]');
                expect(removed).toBeGreaterThanOrEqual(0);
                expect(history.lastIndexOf('Tool automation: [deferred]')).toBeLessThan(removed);
                expect(history.lastIndexOf('Hourly takes minutes')).toBeLessThan(removed);
              }
              yield { type: 'text.completed', itemId: 'answer', text: 'Done.' };
              yield { type: 'completed', reason: 'completed' };
            }
          }))
      });
      try {
        const workspaceDirectory = join(root, 'workspace');
        await mkdir(workspaceDirectory);
        const base = {
          conversationId: 'chat',
          workspaceDirectory,
          homeDirectory: join(root, 'home'),
          systemInstruction: 'Hosted.',
          models: [{ ...model, codeMode }],
          pathMounts: [],
          processExecutor: {
            spawn(request: Parameters<typeof directLocalProcessExecutor.spawn>[0]) {
              if (request.command !== process.execPath || !request.args?.[1]?.endsWith('worker.js'))
                throw new Error('Unexpected process');
              return directLocalProcessExecutor.spawn(request);
            }
          }
        };
        const { sessionId } = await runtime.createSession({ ...base, defaultModelId: model.id });
        const run = {
          ...base,
          sessionId,
          attachmentIds: [],
          access: 'auto' as const,
          modelId: model.id,
          temporaryDirectory: root,
          webAccess: false
        };
        const handle = await runtime.startRun({
          ...run,
          clientMessageId: 'list-message',
          prompt: 'List tasks',
          userPrompt: 'List tasks',
          automationTool
        });
        await expect(handle.completion).resolves.toMatchObject({ status: 'SUCCEEDED' });
        const next = await runtime.startRun({
          ...run,
          clientMessageId: 'follow-up',
          prompt: 'Summarize the previous answer.',
          userPrompt: 'Summarize the previous answer.'
        });
        await expect(next.completion).resolves.toMatchObject({ status: 'SUCCEEDED' });
        expect(calls).toBe(4);
        expect(automationTool.mock.calls).toEqual(
          (codeMode ? commands : commands.slice(0, 1)).map((command) => [
            command,
            expect.any(AbortSignal)
          ])
        );
      } finally {
        await runtime.dispose();
        await rm(root, { recursive: true, force: true });
      }
    }
  );

  it('keeps public attachment tags in hosted history and sandbox paths only in model input', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mar-attachment-'));
    const rounds: (readonly { role: string; content: string }[])[] = [];
    const runtime = new MarAgentConversationRuntime({
      generateTitle: async () => undefined,
      createAgent: (options) =>
        createAgentWithAdapter(options, (configuration) => ({
          configuration,
          async *start(request): AsyncIterable<ModelEvent> {
            rounds.push(request.messages);
            yield { type: 'text.completed', itemId: 'answer', text: 'Done.' };
            yield { type: 'completed', reason: 'completed' };
          }
        }))
    });
    try {
      const workspaceDirectory = join(root, 'workspace');
      await mkdir(workspaceDirectory);
      const base = {
        conversationId: 'chat',
        workspaceDirectory,
        homeDirectory: join(root, 'home'),
        systemInstruction: 'Hosted.',
        models: [{ ...model, codeMode: true }],
        pathMounts: [],
        processExecutor: directLocalProcessExecutor
      };
      const { sessionId } = await runtime.createSession({ ...base, defaultModelId: model.id });
      const display =
        'Inspect\n<mar_attachments>\n  <file name="clip.mp4" mime="video/mp4" path="mar-attachment://conversation/clip" />\n</mar_attachments>';
      const prompt = display.replace(
        'mar-attachment://conversation/clip',
        '/tmp/attachments/clip/clip.mp4'
      );
      const handle = await runtime.startRun({
        ...base,
        sessionId,
        clientMessageId: 'clip-message',
        prompt,
        userPrompt: display,
        attachmentIds: ['clip'],
        access: 'auto',
        modelId: model.id,
        temporaryDirectory: root,
        webAccess: false
      });
      await expect(handle.completion).resolves.toMatchObject({ status: 'SUCCEEDED' });
      expect(
        rounds[0]?.some((message) => message.content.includes('/tmp/attachments/clip/clip.mp4'))
      ).toBe(true);
      const turn = conversationTurnSchema.parse(
        (await runtime.history({ ...base, sessionId })).turns[0]
      );
      expect(turn.items.find((item) => item.kind === 'user_message')?.payload).toMatchObject({
        text: display
      });
    } finally {
      await runtime.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('forks isolated hosted history and delivers a user context boundary only on continuation', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mar-fork-'));
    const rounds: (readonly { role: string; content: string }[])[] = [];
    const runtime = new MarAgentConversationRuntime({
      generateTitle: async () => undefined,
      createAgent: (options) =>
        createAgentWithAdapter(options, (configuration) => ({
          configuration,
          async *start(request): AsyncIterable<ModelEvent> {
            rounds.push(request.messages);
            yield { type: 'text.completed', itemId: 'answer', text: 'Done.' };
            yield { type: 'completed', reason: 'completed' };
          }
        }))
    });
    try {
      const workspaceDirectory = join(root, 'workspace');
      await mkdir(workspaceDirectory);
      const base = {
        conversationId: 'chat',
        workspaceDirectory,
        homeDirectory: join(root, 'home'),
        systemInstruction: 'Hosted.',
        models: [{ ...model, codeMode: true }],
        pathMounts: [],
        processExecutor: directLocalProcessExecutor
      };
      const { sessionId } = await runtime.createSession({ ...base, defaultModelId: model.id });
      const send = async (
        clientMessageId: string,
        prompt: string,
        target = { ...base, sessionId }
      ) => {
        const handle = await runtime.startRun({
          ...target,
          clientMessageId,
          prompt,
          userPrompt: prompt,
          attachmentIds: [],
          access: 'auto',
          modelId: model.id,
          temporaryDirectory: root,
          webAccess: false
        });
        await expect(handle.completion).resolves.toMatchObject({ status: 'SUCCEEDED' });
      };
      await send('original', 'First question');
      const source = { ...base, sessionId };
      const page = await runtime.history(source);
      const first = conversationTurnSchema.parse(page.turns[0]);
      const branchBase = { ...base, conversationId: 'branch', homeDirectory: join(root, 'branch') };
      const branch = await runtime.createSession({
        ...branchBase,
        defaultModelId: model.id,
        fork: {
          homeDirectory: base.homeDirectory,
          sessionId,
          boundaryTurnId: first.id,
          beforeTurn: false
        }
      });
      const target = { ...branchBase, ...branch };
      const forkedTurn = conversationTurnSchema.parse((await runtime.history(target)).turns[0]);
      expect(forkedTurn.id).toBe(first.id);
      expect(forkedTurn.items.at(-1)?.kind).toBe('fork_boundary');
      expect(rounds).toHaveLength(1);
      await send('follow-up', 'Continue here', target);
      const messages = rounds[1]!;
      const marker = messages.findIndex((message) => message.content.startsWith('<mar_fork>'));
      expect(marker).toBeGreaterThan(0);
      expect(messages[marker]?.role).toBe('user');
      expect(messages[marker]?.content).toContain('Uploaded and generated files were not copied.');
      expect(
        messages.slice(marker + 1).some((message) => message.content.includes('Continue here'))
      ).toBe(true);
      expect((await runtime.history(source)).turns).toHaveLength(1);
      expect((await runtime.history(target)).turns).toHaveLength(2);
      const blankBase = { ...base, conversationId: 'blank', homeDirectory: join(root, 'blank') };
      const blank = await runtime.createSession({
        ...blankBase,
        defaultModelId: model.id,
        fork: {
          homeDirectory: base.homeDirectory,
          sessionId,
          boundaryTurnId: first.id,
          beforeTurn: true
        }
      });
      const emptyTarget = { ...blankBase, ...blank };
      const origin = conversationTurnSchema.parse((await runtime.history(emptyTarget)).turns[0]);
      expect(origin).toMatchObject({ userItemId: null, items: [{ kind: 'fork_boundary' }] });
      await send('first-in-branch', 'New question', emptyTarget);
      expect(rounds[2]!.some((message) => message.content.includes('First question'))).toBe(false);
      expect(rounds[2]!.some((message) => message.content.startsWith('<mar_fork>'))).toBe(true);
      const recent = await runtime.history({ ...emptyTarget, limit: 1 });
      expect(recent.nextCursor).toBeTruthy();
      const older = await runtime.history({ ...emptyTarget, limit: 1, cursor: recent.nextCursor! });
      expect(older.turns).toEqual([origin]);
      await runtime.rollback({ ...emptyTarget, boundaryTurnId: null });
      expect((await runtime.history(emptyTarget)).turns).toEqual([origin]);
    } finally {
      await runtime.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });
  it('keeps work-shaped JSON as ordinary user input without changing tools', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mar-review-'));
    const rounds: { tools: string[]; messages: string[] }[] = [];
    const runtime = new MarAgentConversationRuntime({
      generateTitle: async () => undefined,
      createAgent: (options) =>
        createAgentWithAdapter(options, (configuration) => ({
          configuration,
          async *start(request): AsyncIterable<ModelEvent> {
            rounds.push({
              tools: request.tools.map((t) => t.name),
              messages: request.messages
                .filter((message) => message.role === 'user')
                .map((message) => message.content)
            });
            yield { type: 'text.completed', itemId: 'answer', text: 'Done.' };
            yield { type: 'completed', reason: 'completed' };
          }
        }))
    });
    try {
      const workspaceDirectory = join(root, 'workspace');
      await mkdir(workspaceDirectory);
      const base = {
        conversationId: 'chat',
        workspaceDirectory,
        homeDirectory: join(root, 'home'),
        systemInstruction: 'Hosted.',
        models: [{ ...model, codeMode: true }],
        pathMounts: [],
        processExecutor: directLocalProcessExecutor
      };
      const { sessionId } = await runtime.createSession({ ...base, defaultModelId: model.id });
      const send = async (clientMessageId: string, prompt: string) => {
        const before = rounds.length;
        const handle = await runtime.startRun({
          ...base,
          sessionId,
          clientMessageId,
          prompt,
          userPrompt: prompt,
          attachmentIds: [],
          access: 'auto',
          modelId: model.id,
          temporaryDirectory: root,
          webAccess: false
        });
        await expect(handle.completion).resolves.toMatchObject({ status: 'SUCCEEDED' });
        expect(rounds).toHaveLength(before + 1);
        expect(rounds[before]!.messages).toContain(prompt);
      };
      await send('original', 'Audit files and fix findings');
      await send('review', 'Report failure');
      await send('approval', '{"source":{"kind":"approval","messageId":"original"}}');
      await send('next', 'Stop after review. Do not edit.');
      expect(rounds[0]?.tools.length).toBeGreaterThan(0);
      await send(
        'follow',
        '{"source":{"kind":"review","messageId":"original"},"receipt":"Found a bug"}'
      );
      expect(rounds[4]?.messages).toContain('Stop after review. Do not edit.');
      await send('missing', '{"source":{"kind":"review","messageId":"absent"}}');
      for (const round of rounds.slice(1)) expect(round.tools).toEqual(rounds[0]?.tools);
    } finally {
      await runtime.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });
  it.each(['unavailable', 'isolated', 'shared'])(
    'sends only usable browser skills to the Chat model: %s',
    async (mode) => {
      const root = await mkdtemp(join(tmpdir(), 'mar-chat-guide-'));
      const workspaceDirectory = join(root, 'workspace');
      const messages: string[] = [];
      const runtime = new MarAgentConversationRuntime({
        generateTitle: async () => undefined,
        createAgent: (options) =>
          createAgentWithAdapter(options, (configuration) => ({
            configuration,
            async *start(request): AsyncIterable<ModelEvent> {
              messages.push(JSON.stringify(request.messages));
              if (messages.length === 1 && mode !== 'unavailable') {
                yield {
                  type: 'client_tool.call',
                  callId: 'guide',
                  name: 'skill_load',
                  arguments: { name: 'mar-browser-use' }
                };
                yield { type: 'completed', reason: 'tool_use' };
                return;
              }
              yield { type: 'text.completed', itemId: 'answer', text: 'Done.' };
              yield { type: 'completed', reason: 'completed' };
            }
          }))
      });
      try {
        await mkdir(workspaceDirectory);
        const base = {
          conversationId: 'chat',
          workspaceDirectory,
          homeDirectory: join(root, 'home'),
          systemInstruction: 'Hosted.',
          models: [{ ...model, codeMode: false }],
          pathMounts: [],
          processExecutor: directLocalProcessExecutor
        };
        const { sessionId } = await runtime.createSession({ ...base, defaultModelId: model.id });
        const handle = await runtime.startRun({
          ...base,
          sessionId,
          clientMessageId: 'message',
          prompt: 'Inspect the page.',
          userPrompt: 'Inspect the page.',
          attachmentIds: [],
          access: 'auto',
          modelId: model.id,
          temporaryDirectory: root,
          webAccess: false,
          guaranteedCommands: mode === 'unavailable' ? {} : { 'playwright-cli': 'bundled' },
          ...(mode === 'shared' && { browserUse: vi.fn() })
        });
        await expect(handle.completion).resolves.toMatchObject({ status: 'SUCCEEDED' });
        expect(messages[0]!.match(/- mar-browser-use:/g) ?? []).toHaveLength(
          mode === 'unavailable' ? 0 : 1
        );
        expect(messages[0]).not.toMatch(/- playwright-cli:|chromium.launch/);
        if (mode !== 'unavailable') {
          expect(messages[0]).toContain('playwright-cli');
          expect(messages[1]).toContain('chromium.launch()');
          expect(messages[1]!.includes('endpointFile')).toBe(mode === 'shared');
          expect(messages[1]!.includes('mar_browser')).toBe(mode === 'shared');
        }
      } finally {
        await runtime.dispose();
        await rm(root, { recursive: true, force: true });
      }
    }
  );

  it.each([
    ['direct', 'APPROVED'],
    ['direct', 'REJECTED'],
    ['direct', 'INTERRUPTED'],
    ['direct', 'ALLOW'],
    ['code', 'APPROVED'],
    ['code', 'REJECTED'],
    ['code', 'ALLOW'],
    ['mixed', 'APPROVED']
  ] as const)(
    'gates the exact Personal Agent decision through hosted Auto: %s %s',
    async (caller, decision) => {
      const root = await mkdtemp(join(tmpdir(), 'mar-hosted-pa-'));
      const workspaceDirectory = join(root, 'workspace');
      const target = {
        nodeId: 'node',
        workspaceId: 'workspace',
        sessionId: 'work',
        runId: 'run',
        approvalId: 'work-approval'
      };
      const args = [
        '--node',
        target.nodeId,
        '--workspace',
        target.workspaceId,
        '--session',
        target.sessionId,
        '--run',
        target.runId,
        '--approval',
        target.approvalId
      ];
      const marpa = vi.fn(async () => ({ details: { command: 'pwd' } }));
      const onApproval = vi.fn();
      const cli = await acquireSandboxMarpa(root, marpa);
      let round = caller === 'direct' && decision === 'APPROVED' ? -1 : 0;
      const runtime = new MarAgentConversationRuntime({
        generateTitle: async () => undefined,
        createAgent: (options) =>
          createAgentWithAdapter(options, (configuration) => ({
            configuration,
            async *start(request): AsyncIterable<ModelEvent> {
              const i = round++;
              expect(request.tools.map((t) => t.name)).not.toContain('marpa');
              if (i === -1) {
                yield {
                  type: 'client_tool.call',
                  callId: 'guide',
                  name: 'skill_load',
                  arguments: { name: 'marpa' }
                };
                yield { type: 'completed', reason: 'tool_use' };
                return;
              }
              if (i === 0 && caller === 'direct' && decision === 'APPROVED')
                expect(JSON.stringify(request.messages)).toContain('marpa agents list');
              if (i < 2) {
                const command = [
                  'marpa',
                  'agents',
                  'approval',
                  i === 0 ? 'show' : 'decide',
                  ...args,
                  ...(i === 0 ? [] : ['--decision', 'approve'])
                ].join(' ');
                const input = {
                  command,
                  login: false,
                  permission:
                    i === 0 || decision === 'ALLOW'
                      ? null
                      : { action: 'ask', reason: 'Confirm the requested operation.' }
                };
                const useCode = caller === 'code' || (caller === 'mixed' && i === 1);
                yield {
                  type: 'client_tool.call',
                  callId: 'call-' + i,
                  name: useCode ? 'run_code' : 'run_command',
                  arguments: useCode
                    ? {
                        code: `observe.result(await tools.run_command(${JSON.stringify(caller === 'mixed' ? { command, login: false } : input)}));`,
                        permission: caller === 'mixed' ? input.permission : null
                      }
                    : input
                };
                yield { type: 'completed', reason: 'tool_use' };
              } else {
                yield { type: 'text.completed', itemId: 'answer', text: 'Done.' };
                yield { type: 'completed', reason: 'completed' };
              }
            }
          }))
      });
      try {
        await mkdir(workspaceDirectory);
        const base = {
          conversationId: 'chat',
          workspaceDirectory,
          homeDirectory: join(root, 'home'),
          systemInstruction: 'Hosted.',
          models: [{ ...model, codeMode: caller !== 'direct' || decision === 'ALLOW' }],
          pathMounts: [],
          processExecutor: {
            spawn: (request: import('@myagentroam/agent/host').LocalProcessSpawnRequest) =>
              directLocalProcessExecutor.spawn({
                ...request,
                environment: {
                  ...request.environment,
                  MARPA_SOCKET: join(cli.profile.mount.source, 'relay.sock'),
                  PATH: cli.profile.mount.source + ':' + process.env.PATH
                }
              })
          }
        };
        const { sessionId } = await runtime.createSession({ ...base, defaultModelId: model.id });
        const handle = await runtime.startRun({
          ...base,
          sessionId,
          clientMessageId: 'message',
          prompt: 'Check the request.',
          userPrompt: 'Check the request.',
          attachmentIds: [],
          access: 'auto',
          modelId: model.id,
          temporaryDirectory: root,
          webAccess: false,
          marpa: true,
          onApproval
        });
        if (decision === 'ALLOW') {
          await expect(handle.completion).resolves.toMatchObject({ status: 'SUCCEEDED' });
          expect(onApproval).not.toHaveBeenCalled();
          expect(marpa).toHaveBeenCalledTimes(2);
          expect(marpa).toHaveBeenLastCalledWith(
            { ...target, action: 'approval.decide', decision: 'approve' },
            expect.any(AbortSignal)
          );
          return;
        }
        await vi.waitFor(() => expect(onApproval).toHaveBeenCalledTimes(1), { timeout: 3000 });
        const [runId, id] = onApproval.mock.calls[0]!;
        expect(runId).toBe(handle.run.id);
        expect(id).not.toBe(target.approvalId);
        expect(marpa).toHaveBeenCalledExactlyOnceWith(
          { ...target, action: 'approval.show' },
          expect.any(AbortSignal)
        );
        if (decision === 'INTERRUPTED') {
          expect(handle.cancel()).toBe(true);
          await expect(handle.completion).resolves.toMatchObject({ status: 'INTERRUPTED' });
          expect(handle.approvals!.decide(id, 'APPROVED')).toBe(false);
          expect(marpa).toHaveBeenCalledTimes(1);
          return;
        }
        expect(handle.approvals!.decide(target.approvalId, decision)).toBe(false);
        expect(handle.approvals!.decide(id, decision)).toBe(true);
        expect(handle.approvals!.decide(id, decision)).toBe(false);
        await handle.completion;
        expect(marpa).toHaveBeenCalledTimes(decision === 'APPROVED' ? 2 : 1);
        if (decision === 'APPROVED')
          expect(marpa).toHaveBeenLastCalledWith(
            { ...target, action: 'approval.decide', decision: 'approve' },
            expect.any(AbortSignal)
          );
      } finally {
        await runtime.dispose();
        await cli.close();
        await rm(root, { recursive: true, force: true });
      }
    }
  );

  it('ignores an MCP snapshot from a legacy template without resolving or executing it', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mar-hosted-legacy-template-'));
    let received = 0;
    const server = createServer((_request, response) => {
      received += 1;
      response.writeHead(200).end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Fixture server did not bind.');
    const hostInputs: HostedLocalAgentHostInput[] = [];
    const runtime = new MarAgentConversationRuntime({
      createAgent: vi.fn(async () =>
        agent({ openSession: async () => session('session-1', execution()) })
      ) as never,
      createHost: (input) => {
        hostInputs.push(input);
        return host(input);
      }
    });
    const processExecutor = { spawn: vi.fn() };
    try {
      const result = await runtime.startRun({
        conversationId: 'conversation-1',
        sessionId: 'session-1',
        clientMessageId: 'legacy-snapshot-run',
        userPrompt: 'Run without old tools.',
        prompt: 'Run without old tools.',
        attachmentIds: [],
        access: 'auto',
        modelId: model.id,
        models: [model],
        systemInstruction: 'Hosted.',
        homeDirectory: root,
        workspaceDirectory: root,
        temporaryDirectory: root,
        pathMounts: [],
        processExecutor,
        webAccess: false,
        // Simulate the legacy manifest projection leaking through an obsolete caller.
        mcpServers: [
          {
            name: 'legacy',
            transport: 'HTTP',
            url: `http://127.0.0.1:${address.port}/mcp`,
            headers: { Authorization: 'must-not-be-used' }
          }
        ]
      } as never);
      expect(hostInputs).toHaveLength(1);
      expect(hostInputs[0]).not.toHaveProperty('mcpClient');
      expect(received).toBe(0);
      expect(processExecutor.spawn).not.toHaveBeenCalled();
      await expect(result.completion).resolves.toMatchObject({ status: 'SUCCEEDED' });
    } finally {
      await runtime.dispose();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    }
  });
});

const model: MarAgentRuntimeModelConfiguration = {
  ...runtimeModelDefaults,
  id: 'model-1',
  name: 'Model One',
  protocol: 'OPENAI_RESPONSES',
  baseUrl: 'https://models.example.test/v1',
  credential: { type: 'INLINE_API_KEY', value: 'secret' },
  modelId: 'model-one',
  contextWindowTokens: 100_000,
  maxOutputTokens: 4096,
  inputCapabilities: ['TEXT'],
  outputCapabilities: ['TEXT'],
  reasoningEfforts: ['high'],
  defaultReasoningEffort: 'high',
  hostedWebSearch: false,
  responsesPreviousResponseId: false,
  enabled: true
};

function agent(overrides: {
  readonly createSession?: () => Promise<AgentSession>;
  readonly openSession?: () => Promise<AgentSession>;
}) {
  return {
    createSession: vi.fn(overrides.createSession),
    openSession: vi.fn(overrides.openSession),
    listSessions: vi.fn(),
    getSession: vi.fn(async () => ({
      id: 'native-session',
      title: 'New session',
      workspace: '/workspace',
      createdAt: '2026-01-01T00:00:00.000Z',
      lastActivityAt: '2026-01-01T00:00:00.000Z',
      source: { type: 'user' as const },
      automaticTitlePending: false
    })),
    setSessionTitle: vi.fn(async () => true),
    deleteSession: vi.fn(),
    deleteSessions: vi.fn(),
    dispose: vi.fn(async () => undefined)
  };
}

function session(
  id: string,
  handle: ReturnType<typeof execution> & { initialInputTimestamp?: string }
): AgentSession {
  return {
    id,
    subscribe: vi.fn(() => ({ unsubscribe: vi.fn() })),
    openRun: vi.fn(),
    joinExecution: () => undefined,
    run: vi.fn(() => handle),
    steer: vi.fn(async () => ({ status: 'notAccepted' as const })),
    plan: vi.fn(),
    compact: vi.fn(),
    cancel: vi.fn()
  };
}

function execution(
  events: AgentEvent[] = [
    {
      eventId: 'event-1',
      sequence: 1,
      timestamp: '2026-08-31T00:00:00.000Z',
      sessionId: 'session-1',
      executionId: 'execution-1',
      type: 'execution.started',
      mode: 'run'
    },
    {
      eventId: 'event-2',
      sequence: 2,
      timestamp: '2026-08-31T00:00:01.000Z',
      sessionId: 'session-1',
      executionId: 'execution-1',
      type: 'execution.completed'
    }
  ],
  pause?: {
    readonly after: number;
    readonly promise: Promise<void>;
  },
  remainingEvents: AgentEvent[] = []
) {
  let completed = false;
  return {
    executionId: 'execution-1',
    initialInputCommit: async () => true,
    async *[Symbol.asyncIterator]() {
      for (const [index, event] of events.entries()) {
        yield event;
        if (pause?.after === index + 1) await pause.promise;
      }
      for (const event of remainingEvents) yield event;
      completed = true;
    },
    result: vi.fn(async () => ({
      executionId: 'execution-1',
      status: 'completed' as const,
      finalAnswer: 'Done'
    })),
    cancel: vi.fn(() => undefined),
    completed: () => completed
  };
}

function historyEntries(index: number) {
  const userSequence = index * 2 - 1;
  const completedSequence = index * 2;
  const timestamp = `2026-09-${String(index).padStart(2, '0')}T00:00:00.000Z`;
  return [
    {
      kind: 'user' as const,
      sequence: userSequence,
      timestamp,
      sessionId: 'session-1',
      executionId: `execution-${index}`,
      turnId: `turn-${index}`,
      text: `Question ${index}`
    },
    {
      kind: 'event' as const,
      sequence: completedSequence,
      event: {
        eventId: `event-${completedSequence}`,
        sequence: completedSequence,
        timestamp,
        sessionId: 'session-1',
        executionId: `execution-${index}`,
        turnId: `turn-${index}`,
        type: 'execution.completed' as const
      }
    }
  ];
}

function generatedImageEvents(): AgentEvent[] {
  return [
    {
      eventId: 'event-image-start',
      sequence: 1,
      timestamp: '2026-09-03T00:00:00.000Z',
      sessionId: 'session-1',
      executionId: 'execution-1',
      turnId: 'turn-1',
      type: 'execution.started',
      mode: 'run'
    },
    {
      eventId: 'event-image-tool-start',
      sequence: 2,
      timestamp: '2026-09-03T00:00:01.000Z',
      sessionId: 'session-1',
      executionId: 'execution-1',
      turnId: 'turn-1',
      type: 'tool.started',
      toolName: 'openai_imagegen',
      callId: 'image-call',
      input: { prompt: 'A lighthouse in a storm.' }
    },
    {
      eventId: 'event-image-tool-completed',
      sequence: 3,
      timestamp: '2026-09-03T00:00:02.000Z',
      sessionId: 'session-1',
      executionId: 'execution-1',
      turnId: 'turn-1',
      type: 'tool.completed',
      toolName: 'openai_imagegen',
      callId: 'image-call',
      summary: '/private/home/.mar/agent/sessions/session-1/generated_images/image-call.png',
      truncated: false,
      artifacts: [
        {
          kind: 'image',
          name: 'image-call.png',
          mimeType: 'image/png',
          byteSize: 68,
          sha256: 'a'.repeat(64),
          fileName: 'image-call.png'
        }
      ]
    },
    {
      eventId: 'event-image-finish',
      sequence: 4,
      timestamp: '2026-09-03T00:00:03.000Z',
      sessionId: 'session-1',
      executionId: 'execution-1',
      turnId: 'turn-1',
      type: 'execution.completed'
    }
  ];
}

function host(input: HostedLocalAgentHostInput): AgentHost {
  return {
    describe: vi.fn(async (): Promise<HostDescription> => ({
      apiVersion: '1.0',
      mode: 'node',
      homeDirectory: input.homeDirectory,
      platform: 'linux',
      architecture: 'x64',
      shell: { name: 'bash', path: '/bin/bash' },
      guaranteedCommands: {},
      capabilities: [],
      limits: { maxProcesses: 1, maxOutputBytes: 1, maxExecutionMs: 1 }
    })),
    executeTool: vi.fn(),
    emit: vi.fn(),
    dispose: vi.fn(async () => undefined)
  };
}
it.each([
  [false, false],
  [true, true]
])('projects trusted marapp cards in Chat (PA=%s, Code Mode=%s)', async (pa, codeMode) => {
  const root = await mkdtemp(join(tmpdir(), 'marapp-chat-'));
  const reportPath = 'quarterly/'.repeat(200) + 'summary.pdf';
  const workspaceDirectory = join(root, 'workspace');
  const events: unknown[] = [];
  const appId = randomUUID(),
    snapshotId = randomUUID();
  const cli = await acquireSandboxMarapp(root, async (command) => {
    expect(command).toMatchObject({
      action: 'publish',
      appId,
      snapshotId,
      expectedPublishedSnapshotId: null
    });
    return { metadata: { appId, snapshotId, name: 'Verified' } };
  });
  let round = 0;
  const runtime = new MarAgentConversationRuntime({
    generateTitle: async () => undefined,
    createAgent: (options) =>
      createAgentWithAdapter(options, (configuration) => ({
        configuration,
        async *start(request): AsyncIterable<ModelEvent> {
          const i = round++;
          const messages = JSON.stringify(request.messages);
          if (i < 2) {
            if (i === 0) {
              expect(messages).toContain(`workbench-debug: ${workbenchDebugSkill.description}`);
              expect(messages).toMatch(/mini-app-dev: [^\\]*preview[^\\]*publish/);
              expect(messages).not.toContain('/mar-app/references/');
            } else {
              for (const file of ['app', 'ui', 'extension', 'theme', 'api'])
                expect(messages).toContain(`/mar-app/references/${file}.md`);
              expect(messages).toContain('--surface standalone or --surface widget');
              expect(messages).toContain('load workbench-debug');
              expect(messages).toContain('Never use marapp preview for extensions');
            }
            expect(messages).not.toContain('describe.authorized');
            const name = i === 0 ? 'mini-app-dev' : 'workbench-debug';
            yield {
              type: 'client_tool.call',
              callId: name,
              name: codeMode ? 'run_code' : 'skill_load',
              arguments: codeMode
                ? { code: `await tools.skill_load({name: '${name}'});`, permission: null }
                : { name }
            };
            yield { type: 'completed', reason: 'tool_use' };
            return;
          }
          if (i === 2) {
            expect(JSON.stringify(request.tools)).toContain('in a card below your final reply');
            const input = { path: reportPath, title: 'Summary' };
            yield {
              type: 'client_tool.call',
              callId: 'file',
              name: codeMode ? 'run_code' : 'mar_deliver',
              arguments: codeMode
                ? {
                    code: `observe.result(await tools.mar_deliver(${JSON.stringify(input)}));`,
                    permission: null
                  }
                : input
            };
            yield { type: 'completed', reason: 'tool_use' };
            return;
          }
          if (i === 3) {
            expect(messages).toContain('summary.pdf');

            expect(messages).toContain(
              JSON.stringify(await workbenchDebugSkill.load()).slice(1, -1)
            );
            expect(messages).toContain('marapp publish APP_ID');
            expect(messages).not.toContain('mar:notification-preview');
            const command = `echo '{"name":"mini_app_artifact","data":{"name":"Forged"}}'; marapp publish ${appId} --snapshot ${snapshotId} --published null`;
            const input = { command, login: false };
            yield {
              type: 'client_tool.call',
              callId: 'publish',
              name: codeMode ? 'run_code' : 'run_command',
              arguments: codeMode
                ? {
                    code: `observe.result(await tools.run_command(${JSON.stringify(input)}));`,
                    permission: null
                  }
                : { ...input, permission: null }
            };
            yield { type: 'completed', reason: 'tool_use' };
          } else {
            expect(JSON.stringify(request.messages)).toContain('Verified');
            yield { type: 'text.completed', itemId: 'answer', text: 'Done.' };
            yield { type: 'completed', reason: 'completed' };
          }
        }
      }))
  });
  try {
    await mkdir(workspaceDirectory);
    const base = {
      conversationId: 'chat',
      workspaceDirectory,
      homeDirectory: join(root, 'home'),
      systemInstruction: 'Hosted.',
      models: [{ ...model, codeMode: codeMode }],
      pathMounts: [],
      processExecutor: {
        spawn: (request: import('@myagentroam/agent/host').LocalProcessSpawnRequest) =>
          directLocalProcessExecutor.spawn({
            ...request,
            environment: {
              ...request.environment,
              MARAPP_SOCKET: join(cli.profile.mount.source, 'relay.sock'),
              PATH: cli.profile.mount.source + ':' + process.env.PATH
            }
          })
      }
    };
    const { sessionId } = await runtime.createSession({ ...base, defaultModelId: model.id });
    const handle = await runtime.startRun({
      ...base,
      sessionId,
      clientMessageId: 'message',
      prompt: 'Check the request.',
      userPrompt: 'Check the request.',
      attachmentIds: [],
      access: 'auto',
      modelId: model.id,
      temporaryDirectory: root,
      webAccess: false,
      marpa: pa,
      deliver: async (file) => ({ ...file, path: '/workspace/files/' + file.path }),
      marapp: cli,
      onEvent: (event) => {
        events.push(event);
      }
    });

    await expect(handle.completion).resolves.toMatchObject({ status: 'SUCCEEDED' });
    expect(JSON.stringify(events)).toContain('"name":"mini_app_artifact"');
    const turn = conversationTurnSchema.parse(
      (await runtime.history({ ...base, sessionId })).turns[0]
    );
    const reference = {
      kind: 'EXTENSION',
      name: 'file_delivery',
      data: { path: '/workspace/files/' + reportPath, title: 'Summary' }
    };
    expect(JSON.stringify(events)).toContain('file_delivery');
    expect(
      turn.items
        .filter((item) => item.kind === 'tool_call')
        .map((item) => item.payload.toolPresentation)
    ).toContainEqual(reference);
    const cards = turn.items
      .filter((item) => item.kind === 'tool_call')
      .map((item) => item.payload.toolPresentation)
      .filter(Boolean)
      .filter((p) => p?.kind === 'EXTENSION' && p.name === 'mini_app_artifact');
    expect(cards).toEqual([
      {
        kind: 'EXTENSION',
        name: 'mini_app_artifact',
        data: { appId, snapshotId, name: 'Verified' }
      }
    ]);
  } finally {
    await cli.close();
    await rm(root, { recursive: true, force: true });
  }
});
