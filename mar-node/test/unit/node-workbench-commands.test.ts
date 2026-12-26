import { operation, saveTempWorkspace } from './support/node-workbench-commands-fixture.js';
import { connectTestSocket } from './support/control-socket.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { createEnvelope } from '@myagentroam/protocol';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { NodeConnector } from '../../src/connector.js';
import { NodeDatabase, type NodeAgentSession } from '../../src/database.js';
import type { CodexAppServerClient } from '../../src/runner/codex/codex-app-server.js';
import { SessionContextService } from '../../src/session/session-context-service.js';
import { RunWorkbenchService } from '../../src/service/run-workbench-service.js';
import { captureSocket } from './support/codex-connector.js';

describe('Node Workbench Manifest and command control', () => {
  it('reads only the explicit selector kind and never revives native indexes', async () => {
    const readImage = vi.fn(async () => ({ mime: 'image/png', dataBase64: 'aW1hZ2U=' }));
    const service = new RunWorkbenchService({ readImage } as never);
    const image = service.operations()['run.image.read']!;
    await expect(
      image({
        runId: 'native-history:session',
        imageRef: 'file:session%3Aimage.png',
        __requestUserId: 1
      })
    ).resolves.toHaveProperty('image');
    expect(readImage).toHaveBeenLastCalledWith(
      'native-history:session',
      'file:session%3Aimage.png',
      false
    );
    await expect(image({ runId: 'run-1', imageIndex: 0 })).resolves.toHaveProperty('image');
    expect(readImage).toHaveBeenLastCalledWith('run-1', 0, false);
    const gif = { mime: 'image/gif', dataBase64: Buffer.from('GIF89a').toString('base64') };
    readImage.mockResolvedValueOnce(gif);
    await expect(
      image({
        runId: 'native-history:session',
        imageRef: 'file:session%3Aimage.gif',
        preview: { originalGif: true }
      })
    ).resolves.toEqual({ image: { ...gif, resized: false } });
    expect(readImage).toHaveBeenLastCalledWith(
      'native-history:session',
      'file:session%3Aimage.gif',
      true
    );
    readImage.mockClear();
    for (const invalid of [
      { runId: 'native-history:session', imageIndex: 0 },
      { runId: 'native-history:conversation:conversation', imageRef: 'file:image.png' },
      { runId: 'run-1', imageRef: 'file:image.png' },
      { runId: 'native-history:session', imageRef: '/arbitrary/path.png' },
      { runId: 'run-1', imageIndex: 0, imageRef: 'file:image.png' }
    ])
      await expect(image(invalid)).rejects.toThrow('RUN_IMAGE_INVALID');
    expect(readImage).not.toHaveBeenCalled();
    readImage.mockResolvedValueOnce(undefined as never);
    await expect(
      image({ runId: 'native-history:session', imageRef: 'file:missing.png' })
    ).rejects.toThrow('RUN_IMAGE_NOT_FOUND');
  });
  it('serves original Run image bytes unchanged and rechecks the resource before preview cache hits', async () => {
    const sourceBytes = await sharp({
      create: { width: 640, height: 480, channels: 3, background: { r: 70, g: 90, b: 110 } }
    })
      .png()
      .toBuffer();
    const source = { mime: 'image/png', dataBase64: sourceBytes.toString('base64') };
    const original = { ...source };
    const readImage = vi.fn(async () => source);
    const operation = new RunWorkbenchService({ readImage } as never).operations()[
      'run.image.read'
    ]!;
    const request = { runId: 'run-thumbnail-check', imageIndex: 0 };
    const preview = { maxWidth: 320, maxHeight: 240 };

    const detail = (await operation(request)) as { image: typeof source };
    expect(detail.image).toBe(source);
    expect(source).toEqual(original);

    const [first, second] = await Promise.all([
      operation({ ...request, preview }),
      operation({ ...request, preview })
    ]);
    expect(first).toEqual(second);
    const resized = first as { image: { mime: string; dataBase64: string; resized: boolean } };
    expect(resized.image.mime).toBe('image/webp');
    expect(resized.image.resized).toBe(true);
    expect(await sharp(Buffer.from(resized.image.dataBase64, 'base64')).metadata()).toMatchObject({
      format: 'webp',
      width: 320,
      height: 240
    });
    expect(readImage).toHaveBeenCalledTimes(3);
    expect(source).toEqual(original);

    readImage.mockResolvedValueOnce(undefined as never);
    await expect(operation({ ...request, preview })).rejects.toThrow('RUN_IMAGE_NOT_FOUND');
    expect(readImage).toHaveBeenCalledTimes(4);
  });
  it('invalidates Workspace session projections after lifecycle configuration changes', async () => {
    const database = new NodeDatabase(':memory:', 'session-lifecycle-events');
    const workspace = await saveTempWorkspace(database, 'mar-session-lifecycle-');
    const connector = new NodeConnector({ reconnect: false, database });
    const internals = connector as unknown as {
      workspaceSessionService: { markCacheStale(workspaceId: string): void };
      workspaceWorkbenchService: {
        invalidateTopic(workspaceId: string, topic: 'sessions'): Promise<void>;
      };
    };
    try {
      const created = (await operation(connector, 'session.create', {
        workspaceId: workspace.id,
        runner: 'codex',
        cwd: workspace.path,
        modelId: 'gpt-5.5',
        effort: 'medium',
        access: 'read-only',
        bootstrapOnly: true
      })) as { session: { id: string } };
      const markStale = vi.spyOn(internals.workspaceSessionService, 'markCacheStale');
      const invalidate = vi
        .spyOn(internals.workspaceWorkbenchService, 'invalidateTopic')
        .mockResolvedValue(undefined);
      await expect(
        operation(connector, 'session.config.update', {
          sessionId: created.session.id,
          modelId: 'gpt-5.6-sol',
          access: 'full-access'
        })
      ).resolves.toMatchObject({
        session: { modelId: 'gpt-5.6-sol', access: 'full-access' }
      });
      expect(markStale).toHaveBeenCalledWith(workspace.id);
      expect(invalidate).toHaveBeenCalledWith(workspace.id, 'sessions');
    } finally {
      await connector.stop();
    }
  });
  it('invalidates the session list once when automation pins a session and not on replay', async () => {
    const database = new NodeDatabase(':memory:', 'automation-pin-events');
    const workspace = database.saveWorkspace({
      path: '/workspace/automation-pin',
      kind: 'DIRECTORY',
      gitSummary: null
    });
    const connector = new NodeConnector({ reconnect: false, database });
    const internals = connector as unknown as {
      runtime: { createAgentSession(input: unknown): NodeAgentSession };
      sessionLifecycleService: {
        pinForAutomation(input: { workspaceId: string; sessionId: string }): Promise<void>;
      };
      workspaceWorkbenchService: {
        invalidateTopic(workspaceId: string, topic: 'sessions'): Promise<void>;
      };
    };
    try {
      const session = internals.runtime.createAgentSession({
        workspaceId: workspace.id,
        runner: 'mar-agent',
        cwd: workspace.path,
        externalSessionId: 'automation-native'
      });
      const invalidate = vi.spyOn(internals.workspaceWorkbenchService, 'invalidateTopic');
      const input = { workspaceId: workspace.id, sessionId: session.id };
      await internals.sessionLifecycleService.pinForAutomation(input);
      expect(invalidate).toHaveBeenCalledExactlyOnceWith(workspace.id, 'sessions');
      invalidate.mockClear();
      await internals.sessionLifecycleService.pinForAutomation(input);
      expect(invalidate).not.toHaveBeenCalled();
    } finally {
      await connector.stop();
    }
  });
  it('publishes metadata changes and invalidates Workspace projections without requiring a prompt update', async () => {
    const database = new NodeDatabase(':memory:', 'session-metadata-events');
    const workspace = database.saveWorkspace({
      path: '/workspace/session-metadata-events',
      kind: 'DIRECTORY',
      gitSummary: null
    });
    const connector = new NodeConnector({ reconnect: false, database });
    const internals = connector as unknown as {
      runtime: { createAgentSession(input: unknown): NodeAgentSession };
      workbenchEventService: { publish(event: unknown): void };
      workspaceSessionService: { markCacheStale(workspaceId: string): void };
      workspaceWorkbenchService: {
        invalidateTopic(workspaceId: string, topic: 'sessions'): Promise<void>;
      };
    };
    try {
      const session = internals.runtime.createAgentSession({
        workspaceId: workspace.id,
        runner: 'mar-agent',
        cwd: workspace.path,
        externalSessionId: 'metadata-native',
        modelId: 'model',
        access: 'full-access'
      });
      const publish = vi.spyOn(internals.workbenchEventService, 'publish');
      const markStale = vi.spyOn(internals.workspaceSessionService, 'markCacheStale');
      const invalidate = vi
        .spyOn(internals.workspaceWorkbenchService, 'invalidateTopic')
        .mockResolvedValue(undefined);
      const changes = [
        { input: { customTitle: 'Renamed task' }, expected: { customTitle: 'Renamed task' } },
        { input: { pinned: true }, expected: { pinnedAt: expect.any(Number) } },
        { input: { pinned: false }, expected: { pinnedAt: null, pinOrder: null } },
        {
          input: { sessionPrompt: 'Task instructions' },
          expected: { sessionPrompt: 'Task instructions' }
        },
        {
          input: {
            customTitle: 'Combined update',
            pinned: true,
            sessionPrompt: 'New instructions'
          },
          expected: {
            customTitle: 'Combined update',
            pinnedAt: expect.any(Number),
            sessionPrompt: 'New instructions'
          }
        }
      ];
      for (const change of changes) {
        publish.mockClear();
        markStale.mockClear();
        invalidate.mockClear();
        await expect(
          operation(connector, 'session.metadata.update', {
            sessionId: session.id,
            ...change.input
          })
        ).resolves.toMatchObject({ session: change.expected });
        expect(publish).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            category: 'session',
            payload: expect.objectContaining({
              session: expect.objectContaining({
                id: session.id,
                workspaceId: workspace.id,
                ...change.expected
              })
            })
          })
        );
        expect(markStale).toHaveBeenCalledExactlyOnceWith(workspace.id);
        expect(invalidate).toHaveBeenCalledExactlyOnceWith(workspace.id, 'sessions');
      }
      publish.mockClear();
      markStale.mockClear();
      invalidate.mockClear();
      await operation(connector, 'session.metadata.update', { sessionId: session.id });
      await expect(
        operation(connector, 'session.metadata.update', {
          sessionId: session.id,
          pinned: 'invalid'
        })
      ).rejects.toThrow('SESSION_INVALID');
      vi.spyOn(database, 'saveNativeSessionMetadata').mockImplementationOnce(() => {
        throw new Error('METADATA_WRITE_FAILED');
      });
      await expect(
        operation(connector, 'session.metadata.update', {
          sessionId: session.id,
          customTitle: 'Not saved'
        })
      ).rejects.toThrow('METADATA_WRITE_FAILED');
      expect(publish).not.toHaveBeenCalled();
      expect(markStale).not.toHaveBeenCalled();
      expect(invalidate).not.toHaveBeenCalled();
    } finally {
      await connector.stop();
    }
  });
  it('rejects parent detachment and reparenting without side effects', async () => {
    const database = new NodeDatabase(':memory:', 'session-parent-clear');
    const workspace = database.saveWorkspace({
      path: '/workspace/session-parent-clear',
      kind: 'DIRECTORY',
      gitSummary: null
    });
    const connector = new NodeConnector({ reconnect: false, database });
    const internals = connector as unknown as {
      runtime: {
        createAgentSession(input: unknown): NodeAgentSession;
        getAgentSession(sessionId: string): NodeAgentSession | undefined;
      };
      workbenchEventService: { publish(event: unknown): void };
      workspaceSessionService: { markCacheStale(workspaceId: string): void };
      workspaceWorkbenchService: {
        invalidateTopic(workspaceId: string, topic: 'sessions'): Promise<void>;
      };
      pendingSessionGroups: Map<string, unknown>;
      send(type: string, payload: unknown): void;
    };
    try {
      const session = internals.runtime.createAgentSession({
        workspaceId: workspace.id,
        runner: 'mar-agent',
        cwd: workspace.path,
        externalSessionId: 'child-native',
        parentSessionId: 'parent-session'
      });
      database.saveNativeSessionMetadata({
        runner: session.runner,
        externalSessionId: session.externalSessionId!,
        workspaceId: workspace.id,
        parentSessionId: 'parent-session'
      });
      const publish = vi.spyOn(internals.workbenchEventService, 'publish');
      const markStale = vi.spyOn(internals.workspaceSessionService, 'markCacheStale');
      const invalidate = vi
        .spyOn(internals.workspaceWorkbenchService, 'invalidateTopic')
        .mockResolvedValue(undefined);
      const send = vi.spyOn(internals, 'send');
      const clearParent = vi.spyOn(database, 'clearSessionParent');
      const saveMetadata = vi.spyOn(database, 'saveNativeSessionMetadata');

      await expect(
        operation(connector, 'session.metadata.update', {
          sessionId: session.id,
          clearParent: true
        })
      ).rejects.toThrow('SESSION_PARENT_IMMUTABLE');

      await expect(
        operation(connector, 'session.metadata.update', {
          sessionId: session.id,
          parentSessionId: 'another-parent'
        })
      ).rejects.toThrow('SESSION_INVALID');

      await expect(
        operation(connector, 'session.metadata.update', {
          sessionId: session.id,
          clearParent: true,
          customTitle: 'also rename'
        })
      ).rejects.toThrow('SESSION_INVALID');
      await expect(
        operation(connector, 'session.metadata.update', {
          sessionId: session.id,
          clearParent: true,
          pinned: true
        })
      ).rejects.toThrow('SESSION_INVALID');
      await expect(
        operation(connector, 'session.metadata.update', {
          sessionId: session.id,
          clearParent: true,
          sessionPrompt: 'also change the prompt'
        })
      ).rejects.toThrow('SESSION_INVALID');

      expect(
        database.getNativeSessionMetadata(session.runner, session.externalSessionId!, workspace.id)
      ).toMatchObject({ parentSessionId: 'parent-session' });
      expect(internals.runtime.getAgentSession(session.id)).toMatchObject({
        id: session.id,
        parentSessionId: 'parent-session'
      });
      expect(clearParent).not.toHaveBeenCalled();
      expect(saveMetadata).not.toHaveBeenCalled();
      expect(publish).not.toHaveBeenCalled();
      expect(markStale).not.toHaveBeenCalled();
      expect(invalidate).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
      expect(internals.pendingSessionGroups.size).toBe(0);
    } finally {
      await connector.stop();
    }
  });
  it('rejects clearing an immutable parent without interrupting an active run', async () => {
    const database = new NodeDatabase(':memory:', 'session-parent-null-authority');
    const workspace = database.saveWorkspace({
      path: '/workspace/session-parent-null-authority',
      kind: 'DIRECTORY',
      gitSummary: null
    });
    const connector = new NodeConnector({ reconnect: false, database });
    const internals = connector as unknown as {
      runtime: {
        createAgentSession(input: unknown): NodeAgentSession;
        getAgentSession(sessionId: string): NodeAgentSession | undefined;
        createMessageRun(input: unknown): { run: { id: string } };
        transitionRun(id: string, next: 'RUNNING'): { id: string; status: string };
        getRun(id: string): { id: string; sessionId: string; status: string } | undefined;
      };
      workbenchEventService: { publish(event: unknown): void };
      pendingSessionGroups: Map<string, unknown>;
      send(type: string, payload: unknown): void;
    };
    try {
      const session = internals.runtime.createAgentSession({
        workspaceId: workspace.id,
        runner: 'mar-agent',
        cwd: workspace.path,
        externalSessionId: 'stale-child-native',
        parentSessionId: 'parent-session'
      });
      database.saveNativeSessionMetadata({
        runner: session.runner,
        externalSessionId: session.externalSessionId!,
        workspaceId: workspace.id,
        parentSessionId: 'parent-session'
      });
      const activeRun = internals.runtime.createMessageRun({
        sessionId: session.id,
        clientMessageId: 'active-child-run',
        content: 'keep running'
      }).run;
      internals.runtime.transitionRun(activeRun.id, 'RUNNING');

      const clearParent = vi.spyOn(database, 'clearSessionParent');
      const publish = vi.spyOn(internals.workbenchEventService, 'publish');
      const send = vi.spyOn(internals, 'send');
      await expect(
        operation(connector, 'session.metadata.update', {
          sessionId: session.id,
          clearParent: true
        })
      ).rejects.toThrow('SESSION_PARENT_IMMUTABLE');

      expect(
        database.getNativeSessionMetadata(session.runner, session.externalSessionId!, workspace.id)
      ).toMatchObject({ parentSessionId: 'parent-session' });
      expect(internals.runtime.getAgentSession(session.id)?.parentSessionId).toBe('parent-session');
      expect(clearParent).not.toHaveBeenCalled();
      expect(publish).not.toHaveBeenCalled();
      expect(send.mock.calls.filter(([type]) => type === 'session.group.changed')).toEqual([]);
      expect(internals.pendingSessionGroups.size).toBe(0);
      expect(internals.runtime.getRun(activeRun.id)).toMatchObject({
        id: activeRun.id,
        sessionId: session.id,
        status: 'RUNNING'
      });
    } finally {
      await connector.stop();
    }
  });
  it('does not queue or replay a parent-group change for an immutable relation', async () => {
    const database = new NodeDatabase(':memory:', 'session-group-ack-reconnect');
    const workspace = database.saveWorkspace({
      path: '/workspace/session-group-ack-reconnect',
      kind: 'DIRECTORY',
      gitSummary: null
    });
    const connector = new NodeConnector({ reconnect: false, database });
    const internals = connector as unknown as {
      config: unknown;
      runtime: { createAgentSession(input: unknown): NodeAgentSession };
      controlMessages: { handle(raw: string): void };
      connectionLifecycle: {
        register(
          nodeId: string,
          credential: string,
          onConnectionReady: () => void,
          connection: unknown
        ): Promise<void>;
      };
      pendingSessionGroups: Map<string, unknown>;
      send(type: string, payload: unknown): void;
    };
    try {
      internals.config = { serverUrl: 'http://127.0.0.1' };
      connectTestSocket(connector, captureSocket([]));
      const session = internals.runtime.createAgentSession({
        workspaceId: workspace.id,
        runner: 'mar-agent',
        cwd: workspace.path,
        externalSessionId: 'child-native',
        parentSessionId: 'parent-session'
      });
      database.saveNativeSessionMetadata({
        runner: session.runner,
        externalSessionId: session.externalSessionId!,
        workspaceId: workspace.id,
        parentSessionId: 'parent-session'
      });
      const register = vi
        .spyOn(internals.connectionLifecycle, 'register')
        .mockImplementation(async (_nodeId, _credential, onConnectionReady) => onConnectionReady());
      const send = vi.spyOn(internals, 'send');
      const sendControl = (type: string, payload: unknown) =>
        internals.controlMessages.handle(JSON.stringify(createEnvelope(type, payload)));

      await expect(
        operation(connector, 'session.metadata.update', {
          sessionId: session.id,
          clearParent: true
        })
      ).rejects.toThrow('SESSION_PARENT_IMMUTABLE');
      expect(internals.pendingSessionGroups.size).toBe(0);
      expect(send.mock.calls.filter(([type]) => type === 'session.group.changed')).toEqual([]);

      sendControl('registered', { nodeId: session.nodeId, credential: 'test-credential' });
      await vi.waitFor(() =>
        expect(register).toHaveBeenCalledWith(
          session.nodeId,
          'test-credential',
          expect.any(Function),
          expect.any(Object)
        )
      );
      sendControl('authenticated', {});
      sendControl('session.group.ack', {
        nodeId: session.nodeId,
        workspaceId: workspace.id,
        sessionId: session.id,
        sessionGroup: 'MAIN'
      });
      expect(internals.pendingSessionGroups.size).toBe(0);
      expect(send.mock.calls.filter(([type]) => type === 'session.group.changed')).toEqual([]);
      expect(
        database.getNativeSessionMetadata(session.runner, session.externalSessionId!, workspace.id)
      ).toMatchObject({ parentSessionId: 'parent-session' });
    } finally {
      await connector.stop();
    }
  });
  it.each(['up', 'down'] as const)(
    'invalidates only the owning Workspace after moving a persisted pin %s',
    async (direction) => {
      const database = new NodeDatabase(':memory:', 'session-pin-order-events');
      const workspace = database.saveWorkspace({
        path: '/workspace/session-pin-order-events',
        kind: 'DIRECTORY',
        gitSummary: null
      });
      const otherWorkspace = database.saveWorkspace({
        path: '/workspace/other-session-pin-order-events',
        kind: 'DIRECTORY',
        gitSummary: null
      });
      for (const id of ['last', 'moving', 'first'])
        database.saveNativeSessionMetadata({
          runner: 'mar-agent',
          externalSessionId: id,
          workspaceId: workspace.id,
          pinned: true
        });
      database.saveNativeSessionMetadata({
        runner: 'mar-agent',
        externalSessionId: 'other',
        workspaceId: otherWorkspace.id,
        pinned: true
      });
      database.saveNativeSessionMetadata({
        runner: 'mar-agent',
        externalSessionId: 'plain',
        workspaceId: workspace.id,
        customTitle: 'Not pinned'
      });
      const connector = new NodeConnector({ reconnect: false, database });
      const internals = connector as unknown as {
        runtime: { listAgentSessions(): readonly NodeAgentSession[] };
        workspaceWorkbenchService: {
          invalidateTopic(workspaceId: string, topic: 'sessions'): Promise<void>;
        };
      };
      const expectedOrder =
        direction === 'up' ? ['moving', 'first', 'last'] : ['first', 'last', 'moving'];
      const pinnedIds = () =>
        database
          .listSessionRecords(workspace.id)
          .filter((record) => record.pinOrder !== null)
          .map((record) => record.id);
      const invalidate = vi
        .spyOn(internals.workspaceWorkbenchService, 'invalidateTopic')
        .mockImplementation(async () => {
          expect(pinnedIds()).toEqual(expectedOrder);
        });
      try {
        await expect(
          operation(connector, 'session.pin.move', { sessionId: 'moving', direction })
        ).resolves.toEqual({ moved: true });
        expect(pinnedIds()).toEqual(expectedOrder);
        expect(invalidate).toHaveBeenCalledExactlyOnceWith(workspace.id, 'sessions');
        expect(database.listSessionRecords(otherWorkspace.id).map((record) => record.id)).toEqual([
          'other'
        ]);
        expect(internals.runtime.listAgentSessions()).toEqual([]);
        invalidate.mockClear();
        await expect(
          operation(connector, 'session.pin.move', { sessionId: 'moving', direction })
        ).resolves.toEqual({ moved: true });
        expect(pinnedIds()).toEqual(expectedOrder);
        expect(invalidate).toHaveBeenCalledExactlyOnceWith(workspace.id, 'sessions');
        const listed = (await operation(connector, 'session.list', {
          workspaceId: workspace.id,
          registeredOnly: true
        })) as { sessions: { id: string }[] };
        expect(listed.sessions.slice(0, 3).map((session) => session.id)).toEqual(expectedOrder);
        invalidate.mockClear();
        await expect(
          operation(connector, 'session.pin.move', { sessionId: 'plain', direction })
        ).rejects.toThrow('SESSION_NOT_PINNED');
        await expect(
          operation(connector, 'session.pin.move', { sessionId: 'missing', direction })
        ).rejects.toThrow('SESSION_NOT_PINNED');
        await expect(
          operation(connector, 'session.pin.move', { sessionId: 'moving', direction: 'invalid' })
        ).rejects.toThrow('SESSION_PIN_MOVE_INVALID');
        expect(invalidate).not.toHaveBeenCalled();
      } finally {
        await connector.stop();
      }
    }
  );
  it('provides versioned Manifest and Runner Profiles with restricted session metadata and history operations', async () => {
    const workspacePath = await mkdtemp(join(tmpdir(), 'mar-workbench-defaults-'));
    onTestFinished(() => rm(workspacePath, { recursive: true, force: true }));
    const database = new NodeDatabase(':memory:', 'node-workbench');
    const workspace = database.saveWorkspace({
      path: workspacePath,
      kind: 'DIRECTORY',
      gitSummary: null
    });
    const connector = new NodeConnector({
      reconnect: false,
      database,
      capabilities: {
        platform: 'linux',
        architecture: 'x64',
        nodeVersion: process.version,
        codex: { available: true, version: 'codex-cli 0.147.0' },
        claudeCode: { available: false }
      },
      codexProfileClientFactory: () =>
        ({
          start: vi.fn(async () => undefined),
          stop: vi.fn(),
          listModels: vi.fn(async () => ({
            data: [
              {
                model: 'gpt-5.6-sol',
                displayName: 'GPT-5.6-Sol',
                hidden: false,
                isDefault: true,
                defaultReasoningEffort: 'low',
                supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'].map(
                  (reasoningEffort) => ({ reasoningEffort, description: '' })
                )
              },
              ...['gpt-5.6-terra', 'gpt-5.6-luna'].map((model) => ({
                model,
                displayName: model,
                hidden: false,
                isDefault: false,
                defaultReasoningEffort: 'medium',
                supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'].map(
                  (reasoningEffort) => ({ reasoningEffort, description: '' })
                )
              }))
            ],
            nextCursor: null
          }))
        }) as unknown as CodexAppServerClient
    });

    const manifest = (await operation(connector, 'node.workbench.capabilities', {})) as {
      manifest: {
        revision: number;
        conversation: { available: boolean; supportsItemFinalSnapshots: boolean };
        runners: { runner: string; capabilities: string[] }[];
      };
    };
    expect(manifest.manifest).toMatchObject({
      manifestVersion: 1,
      platform: 'linux',
      conversation: { available: true, supportsItemFinalSnapshots: true }
    });
    expect(manifest.manifest.runners).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          runner: 'codex',
          capabilities: expect.arrayContaining(['turn.start'])
        })
      ])
    );
    const cachedProfiles = (await operation(connector, 'runner.profiles.list', {
      waitForRefresh: false
    })) as {
      profiles: { runner: string; models: { id: string }[] }[];
    };
    expect(cachedProfiles.profiles.find((profile) => profile.runner === 'codex')?.models).toEqual(
      []
    );
    const profiles = (await operation(connector, 'runner.profiles.list', {
      waitForRefresh: true
    })) as {
      profiles: {
        runner: string;
        models: { id: string; supportedEfforts: string[] }[];
        accessOptions: { id: string; label: string }[];
        commands: { id: string; interaction: string; description: string }[];
      }[];
      defaults: {
        runner: string;
        modelId: string;
        effort: string;
        access: string;
      }[];
    };
    expect(profiles.defaults).toEqual([]);
    expect(profiles.profiles.map((profile) => profile.runner)).toEqual([
      'opencode',
      'codex',
      'claude-code'
    ]);
    const codexProfile = profiles.profiles.find((profile) => profile.runner === 'codex');
    expect(codexProfile).toMatchObject({
      models: expect.arrayContaining([expect.objectContaining({ id: 'gpt-5.6-sol' })]),
      accessOptions: expect.arrayContaining([
        expect.objectContaining({ id: 'on-request', label: 'On-request' }),
        expect.objectContaining({ id: 'full-access' })
      ])
    });
    expect(codexProfile?.models).toEqual(
      expect.arrayContaining(
        ['gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna'].map((id) =>
          expect.objectContaining({ id })
        )
      )
    );
    expect(profiles.profiles.find((profile) => profile.runner === 'claude-code')).toMatchObject({
      models: expect.arrayContaining([expect.objectContaining({ id: 'sonnet' })]),
      accessOptions: expect.arrayContaining([
        expect.objectContaining({ id: 'accept-edits' }),
        expect.objectContaining({ id: 'bypass', label: 'Bypass permissions' })
      ])
    });
    expect(profiles.profiles.find((profile) => profile.runner === 'codex')).toMatchObject({
      commands: expect.arrayContaining([
        expect.objectContaining({ id: 'compact', interaction: 'IMMEDIATE_ACTION' }),
        expect.objectContaining({ id: 'plan', interaction: 'TOGGLE' }),
        expect.objectContaining({ id: 'fast', interaction: 'TOGGLE' }),
        expect.objectContaining({
          id: 'goal',
          interaction: 'TOGGLE',
          source: 'MAR_RUNTIME',
          inputHint: '/goal'
        })
      ])
    });
    expect(
      profiles.profiles
        .find((profile) => profile.runner === 'codex')
        ?.commands.filter((command) => command.id === 'goal')
    ).toEqual([expect.objectContaining({ source: 'MAR_RUNTIME' })]);
    expect(profiles.profiles.find((profile) => profile.runner === 'claude-code')).toMatchObject({
      commands: [
        expect.objectContaining({ id: 'compact', interaction: 'IMMEDIATE_ACTION' }),
        expect.objectContaining({ id: 'plan', interaction: 'TOGGLE' }),
        expect.objectContaining({ id: 'goal', interaction: 'TOGGLE', source: 'MAR_RUNTIME' })
      ]
    });
    expect(profiles.profiles.find((profile) => profile.runner === 'opencode')).toMatchObject({
      commands: [
        expect.objectContaining({ id: 'compact', interaction: 'IMMEDIATE_ACTION' }),
        expect.objectContaining({ id: 'plan', interaction: 'TOGGLE' }),
        expect.objectContaining({ id: 'goal', interaction: 'TOGGLE', source: 'MAR_RUNTIME' })
      ]
    });
    const commonCommandDescriptions = profiles.profiles.map((profile) =>
      Object.fromEntries(
        profile.commands
          .filter(
            (command) => command.id === 'compact' || command.id === 'plan' || command.id === 'goal'
          )
          .map((command) => [command.id, command.description])
      )
    );
    expect(commonCommandDescriptions).toEqual([
      {
        compact: 'Compact the current session context.',
        plan: 'Toggle collaborative Plan Mode.',
        goal: 'Enter persistent Goal mode.'
      },
      {
        compact: 'Compact the current session context.',
        plan: 'Toggle collaborative Plan Mode.',
        goal: 'Enter persistent Goal mode.'
      },
      {
        compact: 'Compact the current session context.',
        plan: 'Toggle collaborative Plan Mode.',
        goal: 'Enter persistent Goal mode.'
      }
    ]);
    expect(
      profiles.profiles
        .flatMap((profile) => profile.models)
        .some((model) => model.id === 'runner-default')
    ).toBe(false);
    database.saveRunnerDefaults({
      runner: 'codex',
      modelId: 'removed-model',
      effort: 'medium',
      access: 'on-request'
    });
    expect(
      (
        (await operation(connector, 'runner.profiles.list', {})) as {
          defaults: unknown[];
        }
      ).defaults
    ).toEqual([
      {
        runner: 'codex',
        modelId: 'removed-model',
        effort: 'medium',
        access: 'on-request'
      }
    ]);
    const savedDefaults = (await operation(connector, 'runner.defaults.save', {
      runner: 'codex',
      modelId: 'gpt-5.6-terra',
      effort: 'high',
      access: 'workspace-write'
    })) as { defaults: { runner: string; modelId: string; effort: string; access: string } };
    expect(savedDefaults.defaults).toEqual({
      runner: 'codex',
      modelId: 'gpt-5.6-terra',
      effort: 'high',
      access: 'workspace-write'
    });
    const savedClaudeDefaults = (await operation(connector, 'runner.defaults.save', {
      runner: 'claude-code',
      modelId: 'sonnet',
      effort: 'medium',
      access: 'default'
    })) as { defaults: { runner: string; modelId: string; effort: string; access: string } };
    expect(savedClaudeDefaults.defaults).toMatchObject({ runner: 'claude-code' });
    expect(
      (
        (await operation(connector, 'runner.profiles.list', {})) as {
          defaults: { runner: string }[];
        }
      ).defaults.map((value) => value.runner)
    ).toEqual(['claude-code', 'codex']);
    await expect(
      operation(connector, 'runner.defaults.save', {
        runner: 'codex',
        modelId: 'model-selected-by-web',
        effort: 'custom-effort',
        access: 'workspace-write'
      })
    ).resolves.toMatchObject({
      defaults: {
        runner: 'codex',
        modelId: 'model-selected-by-web',
        effort: 'custom-effort',
        access: 'workspace-write'
      }
    });
    await expect(
      operation(connector, 'session.create', {
        workspaceId: workspace.id,
        runner: 'codex',
        cwd: workspace.path,
        modelId: 'model-selected-by-web',
        effort: 'custom-effort',
        access: 'custom-access',
        bootstrapOnly: true
      })
    ).resolves.toMatchObject({
      session: {
        runner: 'codex',
        modelId: 'model-selected-by-web',
        effort: 'custom-effort',
        access: 'custom-access'
      }
    });
    const created = (await operation(connector, 'session.create', {
      workspaceId: workspace.id,
      runner: 'codex',
      cwd: workspace.path,
      modelId: 'gpt-5.6-sol',
      effort: 'high',
      access: 'full-access',
      title: 'Read the current project structure first'
    })) as { session: { id: string; runnerTitle: string | null } };
    const session = created.session;
    expect(session.runnerTitle).toBe('Read the current project structure first');

    const configured = (await operation(connector, 'session.config.update', {
      sessionId: session.id,
      modelId: 'gpt-5.6-sol',
      effort: 'high',
      access: 'full-access'
    })) as { session: { modelId: string; effort: string; access: string } };
    expect(configured.session).toMatchObject({
      modelId: 'gpt-5.6-sol',
      effort: 'high',
      access: 'full-access'
    });
    expect(
      (
        (await operation(connector, 'runner.profiles.list', {})) as {
          defaults: { runner: string; modelId: string; effort: string; access: string }[];
        }
      ).defaults.find((value) => value.runner === 'codex')
    ).toEqual({
      runner: 'codex',
      modelId: 'gpt-5.6-sol',
      effort: 'high',
      access: 'full-access'
    });
    await expect(
      operation(connector, 'session.config.update', {
        sessionId: session.id,
        modelId: 'sonnet',
        effort: 'high',
        access: 'workspace-write'
      })
    ).resolves.toMatchObject({
      session: {
        modelId: 'sonnet',
        effort: 'high',
        access: 'workspace-write'
      }
    });
    await expect(
      operation(connector, 'session.config.update', {
        sessionId: session.id,
        modelId: '',
        effort: 'high',
        access: 'workspace-write'
      })
    ).rejects.toThrow('SESSION_INVALID');

    const updated = (await operation(connector, 'session.metadata.update', {
      sessionId: session.id,
      customTitle: 'current task',
      pinned: true
    })) as {
      session: { customTitle: string; pinnedAt: number | null; runtime: { level: string } };
    };
    expect(updated.session).toMatchObject({
      customTitle: 'current task',
      pinnedAt: expect.any(Number),
      runtime: { level: 'MANAGED' }
    });
    for (const customTitle of [null, '', '   ']) {
      await expect(
        operation(connector, 'session.metadata.update', { sessionId: session.id, customTitle })
      ).rejects.toThrow('SESSION_TITLE_REQUIRED');
    }
    await expect(
      operation(connector, 'session.metadata.update', {
        sessionId: session.id,
        customTitle: 123
      })
    ).rejects.toThrow('SESSION_INVALID');
    await expect(
      operation(connector, 'session.metadata.update', {
        sessionId: session.id,
        customTitle: 'Title'.repeat(81)
      })
    ).rejects.toThrow('SESSION_TITLE_INVALID');
    await expect(
      operation(connector, 'session.metadata.update', { sessionId: session.id, pinned: 'yes' })
    ).rejects.toThrow('SESSION_INVALID');
    await expect(
      operation(connector, 'session.turns.list', { sessionId: session.id, limit: 0 })
    ).rejects.toThrow('EVENT_CURSOR_INVALID');
    await expect(
      operation(connector, 'session.command.execute', {
        sessionId: session.id,
        commandId: 'not-declared',
        input: '/not-declared'
      })
    ).rejects.toThrow('RUNNER_COMMAND_UNAVAILABLE');
    database.close();
  });
  it('creates a distinct Manifest revision when the Runner capability snapshot changes', async () => {
    const firstDatabase = new NodeDatabase(':memory:', 'node-unavailable');
    const secondDatabase = new NodeDatabase(':memory:', 'node-available');
    const unavailable = new NodeConnector({
      reconnect: false,
      database: firstDatabase,
      capabilities: {
        platform: 'linux',
        architecture: 'x64',
        nodeVersion: process.version,
        codex: { available: false },
        claudeCode: { available: false }
      }
    });
    const available = new NodeConnector({
      reconnect: false,
      database: secondDatabase,
      capabilities: {
        platform: 'linux',
        architecture: 'x64',
        nodeVersion: process.version,
        codex: { available: true, version: 'codex-cli 0.147.0' },
        claudeCode: { available: false }
      }
    });
    const first = (await operation(unavailable, 'node.workbench.capabilities', {})) as {
      manifest: { revision: number };
    };
    const second = (await operation(available, 'node.workbench.capabilities', {})) as {
      manifest: { revision: number };
    };
    expect(first.manifest.revision).not.toBe(second.manifest.revision);
    firstDatabase.close();
    secondDatabase.close();
  });
  it('publishes a complete Turn for a command Run first Item with no user message and does not duplicate terminal state', () => {
    const database = new NodeDatabase(':memory:', 'node-command-item-turn');
    const workspace = database.saveWorkspace({
      path: '/workspace/command-item-turn',
      kind: 'DIRECTORY',
      gitSummary: null
    });
    const connector = new NodeConnector({ reconnect: false, database });
    const internals = connector as unknown as {
      runtime: {
        createAgentSession(input: Record<string, unknown>): NodeAgentSession;
        adoptRun(input: Record<string, unknown>): { id: string };
      };
      nativeSessionWatchService: {
        emitRealtime(sessionId: string, event: { category: string; payload: unknown }): boolean;
      };
      emitRunEvent(runId: string, eventType: string, payload: unknown, status?: 'SUCCEEDED'): void;
      emitConversationItem(runId: string, item: unknown): void;
    };
    const session = internals.runtime.createAgentSession({
      workspaceId: workspace.id,
      runner: 'mar-agent',
      cwd: workspace.path,
      externalSessionId: 'mar-command-session',
      nativeControl: 'MAR_MANAGED'
    });
    const run = internals.runtime.adoptRun({
      runId: 'mar-command-run',
      sessionId: session.id,
      runner: 'mar-agent',
      cwd: workspace.path,
      externalSessionId: 'mar-command-session'
    });
    const emitted: Array<{ category: string; payload: unknown }> = [];
    vi.spyOn(internals.nativeSessionWatchService, 'emitRealtime').mockImplementation(
      (_sessionId, event) => {
        emitted.push(event);
        return true;
      }
    );

    internals.emitConversationItem(run.id, {
      itemId: 'mar-agent-compact:compact-1',
      kind: 'context_compaction',
      status: 'IN_PROGRESS',
      payload: { phase: 'STARTED', summary: null },
      merge: true
    });

    expect(emitted).toContainEqual(
      expect.objectContaining({
        category: 'conversation',
        payload: expect.objectContaining({
          turn: expect.objectContaining({
            runId: run.id,
            userItemId: null,
            items: [
              expect.objectContaining({
                kind: 'context_compaction',
                status: 'IN_PROGRESS',
                payload: { phase: 'STARTED', summary: null }
              })
            ]
          })
        })
      })
    );

    const terminalSession = internals.runtime.createAgentSession({
      workspaceId: workspace.id,
      runner: 'mar-agent',
      cwd: workspace.path,
      externalSessionId: 'mar-terminal-command-session',
      nativeControl: 'MAR_MANAGED'
    });
    const terminalRun = internals.runtime.adoptRun({
      runId: 'mar-terminal-command-run',
      sessionId: terminalSession.id,
      runner: 'mar-agent',
      cwd: workspace.path,
      externalSessionId: 'mar-terminal-command-session'
    });
    emitted.length = 0;

    internals.emitRunEvent(
      terminalRun.id,
      'conversation.item',
      {
        itemId: 'mar-agent-compact:compact-terminal',
        kind: 'context_compaction',
        status: 'COMPLETED',
        payload: { phase: 'COMPLETED', summary: null },
        merge: true
      },
      'SUCCEEDED'
    );

    const terminalTurnFrames = emitted.filter(
      (event) =>
        event.category === 'conversation' &&
        typeof event.payload === 'object' &&
        event.payload !== null &&
        'turn' in event.payload
    );
    expect(terminalTurnFrames).toHaveLength(1);
    expect(terminalTurnFrames[0]?.payload).toEqual(
      expect.objectContaining({
        turn: expect.objectContaining({
          runId: terminalRun.id,
          status: 'SUCCEEDED',
          items: [
            expect.objectContaining({
              kind: 'context_compaction',
              status: 'COMPLETED',
              payload: { phase: 'COMPLETED', summary: null }
            })
          ]
        })
      })
    );
    connector.stop();
  });
  it('clears stale context and publishes null when a known value becomes unknown', async () => {
    vi.useFakeTimers();
    const session = {
      id: 'session-context-cleared',
      workspaceId: 'workspace-context-cleared',
      externalSessionId: 'native-context-cleared',
      modelId: 'model-context-cleared'
    } as NodeAgentSession;
    let usage:
      | { readonly model: string; readonly usedTokens: number; readonly maxTokens: number }
      | undefined = {
      model: 'provider-model',
      usedTokens: 125_836,
      maxTokens: 200_000
    };
    const publish = vi.fn();
    const service = new SessionContextService({
      runners: {
        product: () => ({
          readContextUsage: async () => usage
        })
      } as never,
      session: () => session,
      stopped: () => false,
      publish
    });
    try {
      await service.read(session);
      expect(service.snapshot(session.id)).toMatchObject({ usedTokens: 125_836 });

      usage = undefined;
      service.schedule(session);
      await vi.advanceTimersByTimeAsync(100);

      expect(service.snapshot(session.id)).toBeNull();
      expect(publish).toHaveBeenCalledWith({
        sessionId: session.id,
        workspaceId: session.workspaceId,
        context: null,
        pending: false
      });
    } finally {
      service.dispose();
      vi.useRealTimers();
    }
  });
  it('restores the existing Thread before returning the managed Codex compact Run and settles it after compaction', async () => {
    const database = new NodeDatabase(':memory:', 'node-compact');
    const workspace = await saveTempWorkspace(database, 'mar-compact-');
    let notify: ((notification: { method: string; params: unknown }) => void) | undefined;
    const configuredEnvironments: Readonly<Record<string, string>>[] = [];
    const resumeThread = vi.fn().mockResolvedValue({ thread: { id: 'thread-compact' } });
    const compactRequest = vi.fn().mockResolvedValue({});
    const createCodexClient = () => ({
      onNotification(listener: (notification: { method: string; params: unknown }) => void) {
        notify = listener;
        return () => undefined;
      },
      start: async () => undefined,
      resumeThread,
      request: compactRequest,
      configureEnvironment: (environment: Readonly<Record<string, string>>) =>
        configuredEnvironments.push(environment),
      clearEnvironment: () => undefined,
      stop: () => undefined
    });
    const codexClient = createCodexClient();
    const connector = new NodeConnector({
      reconnect: false,
      database,
      capabilities: {
        platform: 'linux',
        architecture: 'x64',
        nodeVersion: process.version,
        codex: { available: true, version: 'codex-cli 0.147.0' },
        claudeCode: { available: false }
      },
      codexClient: codexClient as never,
      codexRunClientFactory: () => createCodexClient() as never
    });
    const internals = connector as unknown as {
      runtime: {
        createAgentSession(input: Record<string, unknown>): { id: string };
        setNativeControl(id: string, control: 'MAR_MANAGED'): void;
        getRun(runId: string): { status: string } | undefined;
        pauseSessionQueue(sessionId: string): void;
        sessionQueue(sessionId: string): { paused: boolean };
      };
      codexClient: {
        readContextUsage(session: unknown): Promise<{
          model: string;
          usedTokens: number;
          maxTokens: number;
        }>;
      };
      nativeSessionWatchService: {
        emitRealtime(sessionId: string, event: { category: string; payload: unknown }): void;
      };
    };
    const session = internals.runtime.createAgentSession({
      workspaceId: workspace.id,
      runner: 'codex',
      cwd: workspace.path,
      externalSessionId: 'thread-compact',
      nativeControl: 'MAR_MANAGED'
    });
    const sent: { type: string; payload: Record<string, unknown> }[] = [];
    connectTestSocket(connector, captureSocket(sent));
    const emitRealtime = vi.spyOn(internals.nativeSessionWatchService, 'emitRealtime');
    internals.runtime.pauseSessionQueue(session.id);
    const result = (await operation(connector, 'session.command.execute', {
      sessionId: session.id,
      commandId: 'compact',
      input: '/compact',
      secretEnvironment: { API_KEY: 'first' }
    })) as { run: { id: string } };
    expect(resumeThread).toHaveBeenCalledWith('thread-compact', workspace.path, undefined);
    expect(compactRequest).toHaveBeenCalledWith('thread/compact/start', {
      threadId: 'thread-compact'
    });
    expect(resumeThread.mock.invocationCallOrder[0]).toBeLessThan(
      compactRequest.mock.invocationCallOrder[0]!
    );
    await vi.waitFor(() => {
      expect(internals.runtime.sessionQueue(session.id).paused).toBe(false);
    });
    await expect(
      operation(connector, 'session.command.execute', {
        sessionId: session.id,
        commandId: 'compact',
        input: '/compact'
      })
    ).rejects.toThrow('RUNNER_COMMAND_UNAVAILABLE');
    const contextRead = vi.spyOn(internals.codexClient, 'readContextUsage').mockResolvedValue({
      model: 'gpt-5.6-sol',
      usedTokens: 20_000,
      maxTokens: 200_000
    });
    expect(internals.runtime.getRun(result.run.id)?.status).toBe('RUNNING');
    notify?.({
      method: 'turn/started',
      params: { threadId: 'thread-compact', turn: { id: 'turn-compact' } }
    });
    expect(internals.runtime.getRun(result.run.id)?.status).toBe('RUNNING');
    notify?.({
      method: 'turn/completed',
      params: { threadId: 'thread-compact', turn: { id: 'turn-compact', status: 'completed' } }
    });
    expect(internals.runtime.getRun(result.run.id)).toBeUndefined();
    await operation(connector, 'session.command.execute', {
      sessionId: session.id,
      commandId: 'compact',
      input: '/compact',
      secretEnvironment: { API_KEY: 'second' }
    });
    expect(configuredEnvironments).toEqual([
      expect.objectContaining({
        API_KEY: 'first',
        MAR_CTL_CONTEXT_REQUIRED: '1',
        MAR_NODE_CONTEXT: '1',
        MAR_USERNAME: ''
      }),
      expect.objectContaining({
        API_KEY: 'second',
        MAR_CTL_CONTEXT_REQUIRED: '1',
        MAR_NODE_CONTEXT: '1',
        MAR_USERNAME: ''
      })
    ]);
    const compactRunEvent = emitRealtime.mock.calls.find(
      ([sessionId, event]) =>
        sessionId === 'thread-compact' &&
        event.category === 'run' &&
        ((event.payload as { run?: { id?: string } }).run?.id ?? '') === result.run.id
    );
    expect(
      (compactRunEvent?.[1].payload as { run?: { sessionId?: string } }).run?.sessionId ?? ''
    ).toBe('thread-compact');
    await vi.waitFor(() => {
      expect(contextRead).toHaveBeenCalled();
      expect(
        emitRealtime.mock.calls.some(
          ([sessionId, event]) =>
            sessionId === 'thread-compact' &&
            event.category === 'session' &&
            (event.payload as { context?: { usedTokens?: number } }).context?.usedTokens === 20_000
        )
      ).toBe(true);
    });
    connector.stop();
  });
});
