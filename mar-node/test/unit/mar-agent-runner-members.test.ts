import { serializeComposerTag } from '@myagentroam/protocol';
import { codeModeEvents } from './support/mar-agent-runner-fixture.js';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openAgentSessionCatalog } from '../../../mar-agent/src/index.js';
import { JsonlSessionStore } from '../../../mar-agent/src/session/store/index.js';
import { JsonlSessionStore as RuntimeJsonlSessionStore } from '../../../mar-agent/dist/session/store/index.js';
import { activeSessionDirectory } from '../../../mar-agent/test/support/jsonl-session-path.js';
import { describe, expect, it, vi } from 'vitest';
import { MarAgentRunner } from '../../src/runner/mar-agent-runner.js';
import { unavailableCapabilities } from '../../src/capabilities.js';
import { NodeConnector } from '../../src/connector.js';
import { NodeDatabase, type NodeAgentSession } from '../../src/database.js';
import { MarAgentConversationNormalizer } from '../../src/runner/mar-agent/conversation-normalizer.js';
import { RunAttachmentService } from '../../src/service/run-attachment-service.js';

describe('MAR Agent Node Runner', () => {
  it('prefers personalized Code Mode calls and deduplicates them against observations', () => {
    const normalizer = new MarAgentConversationNormalizer();
    const patchInput = '*** Begin Patch\n*** Add File: ledger.txt\n+ledger\n*** End Patch';
    const patchData = {
      files: [{ path: 'ledger.txt', operation: 'added', addedLines: 1, deletedLines: 0 }],
      totals: { files: 1, addedLines: 1, deletedLines: 0 }
    };
    const patchCall = {
      callId: 'ledger-patch',
      toolName: 'apply_patch',
      input: patchInput,
      status: 'completed',
      result: { content: 'Patch applied.', data: patchData }
    };
    const subagentCall = {
      callId: 'ledger-subagent',
      toolName: 'agent_start',
      input: { description: 'Review ledger', prompt: 'Review the call ledger.', role: 'review' },
      status: 'completed',
      result: {
        content: 'Subagent started.',
        data: {
          agentId: 'ledger-agent',
          description: 'Review ledger',
          status: 'running'
        }
      }
    };
    const calls = [
      patchCall,
      subagentCall,
      {
        callId: 'ledger-running',
        toolName: 'apply_patch',
        input: patchInput,
        status: 'running',
        result: { content: 'Still running.', data: patchData }
      },
      {
        callId: 'ledger-malformed',
        toolName: 'apply_patch',
        input: patchInput,
        status: 'completed',
        result: { data: patchData }
      },
      {
        callId: 'ledger-exec',
        toolName: 'run_command',
        input: { command: 'echo ignored' },
        status: 'completed',
        result: { content: 'ignored', data: { stdout: 'ignored' } }
      },
      {
        callId: 'ledger-generic',
        toolName: 'custom_tool',
        input: {},
        status: 'completed',
        result: { content: 'ignored', data: { value: 'ignored' } }
      }
    ];
    const items = codeModeEvents('run_code', 'outer-ledger', 'completed', [], {
      calls,
      omitObservations: true
    }).flatMap((event) => normalizer.normalize(event));

    expect(items.find((item) => item.itemId === 'mar-agent-tool:ledger-patch')).toMatchObject({
      kind: 'file_change',
      status: 'COMPLETED',
      payload: { changes: [{ path: 'ledger.txt', change: 'ADDED', additions: 1, deletions: 0 }] }
    });
    expect(items.find((item) => item.itemId === 'mar-agent-tool:ledger-subagent')).toMatchObject({
      kind: 'tool_call',
      status: 'COMPLETED',
      payload: { subagentOperation: 'START', subagentId: 'ledger-agent' }
    });
    for (const item of items.filter((item) =>
      ['mar-agent-tool:ledger-patch', 'mar-agent-tool:ledger-subagent'].includes(item.itemId)
    ))
      expect(item).not.toHaveProperty('parentItemId');
    expect(
      items.some((item) =>
        [
          'mar-agent-tool:ledger-running',
          'mar-agent-tool:ledger-malformed',
          'mar-agent-tool:ledger-exec',
          'mar-agent-tool:ledger-generic'
        ].includes(item.itemId)
      )
    ).toBe(false);
    expect(items.filter((item) => item.kind === 'file_change')).toHaveLength(1);

    const duplicateObservation = {
      type: 'tool_result',
      id: 'ledger-observation',
      source: { callId: 'ledger-patch', toolName: 'apply_patch', input: patchInput },
      outcome: 'completed',
      result: {
        content: 'Different projection must not replace the ledger call.',
        data: {
          files: [{ path: 'observation.txt', operation: 'added', addedLines: 1, deletedLines: 0 }],
          totals: { files: 1, addedLines: 1, deletedLines: 0 }
        }
      }
    };
    const replayItems = codeModeEvents(
      'run_code_wait',
      'outer-ledger-replay',
      'completed',
      [duplicateObservation],
      { cached: true }
    ).flatMap((event) => normalizer.normalize(event));
    expect(replayItems.some((item) => item.kind === 'file_change')).toBe(false);

    const precedenceNormalizer = new MarAgentConversationNormalizer();
    const precedenceObservation = {
      ...duplicateObservation,
      id: 'precedence-observation',
      source: { ...duplicateObservation.source, callId: 'precedence-call' }
    };
    const precedenceCall = {
      ...patchCall,
      callId: 'precedence-call',
      result: {
        content: 'Ledger source wins.',
        data: {
          files: [{ path: 'calls-ledger.txt', operation: 'added', addedLines: 1, deletedLines: 0 }],
          totals: { files: 1, addedLines: 1, deletedLines: 0 }
        }
      }
    };
    const precedenceItems = codeModeEvents(
      'run_code',
      'outer-precedence',
      'completed',
      [precedenceObservation],
      { calls: [precedenceCall] }
    ).flatMap((event) => precedenceNormalizer.normalize(event));
    expect(precedenceItems.find((item) => item.kind === 'file_change')).toMatchObject({
      payload: { changes: [{ path: 'calls-ledger.txt' }] }
    });

    const malformedNormalizer = new MarAgentConversationNormalizer();
    const malformedCallsItems = codeModeEvents(
      'run_code',
      'outer-malformed-calls',
      'completed',
      [precedenceObservation],
      { calls: [null] }
    ).flatMap((event) => malformedNormalizer.normalize(event));
    expect(malformedCallsItems.some((item) => item.kind === 'file_change')).toBe(false);

    const failedCall = {
      ...patchCall,
      callId: 'ledger-partial-failure',
      status: 'failed',
      result: {
        content: 'Patch failed after changing a file.',
        data: {
          files: [{ path: 'partial.txt', operation: 'modified', addedLines: 1, deletedLines: 1 }],
          totals: { files: 1, addedLines: 1, deletedLines: 1 }
        }
      }
    };
    const failedItems = codeModeEvents('run_code', 'outer-ledger-failed', 'failed', [], {
      calls: [failedCall],
      omitObservations: true
    }).flatMap((event) => normalizer.normalize(event));
    expect(
      failedItems.find((item) => item.itemId === 'mar-agent-tool:ledger-partial-failure')
    ).toMatchObject({
      kind: 'file_change',
      status: 'FAILED',
      payload: { changes: [{ path: 'partial.txt', change: 'MODIFIED' }] }
    });
  });
  it('classifies SDK Catalog history as the Runner official source', async () => {
    const runner = new MarAgentRunner();
    await expect(
      runner.readConversationHistory({
        official: async () => ({ turns: [], nextCursor: null })
      })
    ).resolves.toEqual({ turns: [], nextCursor: null, source: 'official' });
  });
  it('isolates corrupt legacy title previews without hiding healthy discovered Sessions', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-agent-runner-title-corrupt-'));
    try {
      const store = await JsonlSessionStore.open(home);
      const corrupt = await store.createSession({ workspace: '/workspace' });
      const healthy = await store.createSession({ workspace: '/workspace' });
      try {
        for (const session of [corrupt, healthy]) {
          await store.append(session.id, {
            type: 'execution.header',
            executionId: 'execution',
            turnId: 'turn',
            payload: { modelId: 'model', reasoningEffort: 'low' }
          });
          await store.append(session.id, {
            type: 'turn.user',
            executionId: 'execution',
            turnId: 'turn',
            payload: { prompt: 'First user message' }
          });
        }
      } finally {
        await store.close();
      }
      const indexPath = join(home, '.mar', 'agent', 'sessions', 'index.json');
      const index = JSON.parse(await readFile(indexPath, 'utf8'));
      for (const meta of index.sessions) {
        delete meta.resume.firstUserMessageIndexed;
        delete meta.resume.firstUserMessagePreview;
      }
      await writeFile(indexPath, JSON.stringify(index));
      const corruptPath = join(
        await activeSessionDirectory(home, corrupt.id),
        'events-000001.jsonl'
      );
      await writeFile(corruptPath, '{invalid}\n' + (await readFile(corruptPath, 'utf8')));
      const runner = new MarAgentRunner(home);
      const discovered = await runner.discoverSessions(
        {
          workspaces: [],
          createProjection: (input) =>
            ({
              id: input.externalSessionId,
              runnerTitle: input.title
            }) as NodeAgentSession
        },
        { id: 'workspace', path: '/workspace', kind: 'DIRECTORY', gitSummary: null }
      );
      expect(discovered).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: healthy.id, runnerTitle: 'First user message' }),
          expect.objectContaining({ id: corrupt.id, runnerTitle: 'New session' })
        ])
      );
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
  it('removes all MAR members through one real Core maintenance transaction', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-agent-runner-tree-home-'));
    try {
      const store = await JsonlSessionStore.open(home);
      const first = await store.createSession({ workspace: '/workspace' });
      const second = await store.createSession({ workspace: '/workspace' });
      await store.close();
      const runner = new MarAgentRunner(home);
      const release = vi.fn(async () => undefined);
      const invalidate = vi.fn();
      runner.setSessionResourceReleaser(release);
      runner.setWebSessionInvalidator(invalidate);
      const members = [first, second].map(
        ({ id }) => ({ id, runner: 'mar-agent', externalSessionId: id }) as NodeAgentSession
      );
      await expect(
        runner.removeNativeMembers([
          ...members,
          { id: 'missing', runner: 'mar-agent', externalSessionId: 'missing' } as NodeAgentSession
        ])
      ).rejects.toThrow();
      expect(invalidate).not.toHaveBeenCalled();
      let catalog = await openAgentSessionCatalog({ homeDirectory: home });
      try {
        expect((await catalog.list({ limit: 20 })).sessions.map((item) => item.id)).toEqual(
          expect.arrayContaining([first.id, second.id])
        );
      } finally {
        await catalog.close();
      }
      await runner.removeNativeMembers(members);
      expect(release).toHaveBeenCalledWith(first.id);
      expect(release).toHaveBeenCalledWith(second.id);
      expect(invalidate.mock.calls.map(([id]) => id)).toEqual(
        expect.arrayContaining([first.id, second.id])
      );
      catalog = await openAgentSessionCatalog({ homeDirectory: home });
      try {
        expect((await catalog.list({ limit: 20 })).sessions).toEqual([]);
      } finally {
        await catalog.close();
      }
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
  it('clears a native MAR Agent session after releasing its warm resources', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-agent-runner-clear-home-'));
    try {
      const store = await JsonlSessionStore.open(home);
      const native = await store.createSession({ title: 'Kept', workspace: '/workspace' });
      await store.append(native.id, {
        type: 'turn.user',
        payload: { prompt: 'clear this' },
        executionId: 'execution',
        turnId: 'turn'
      });
      await store.close();
      const runner = new MarAgentRunner(home);
      const releaseSessionResources = vi.fn(async () => undefined);
      const invalidate = vi.fn();
      runner.setSessionResourceReleaser(releaseSessionResources);
      runner.setWebSessionInvalidator(invalidate);

      await expect(
        runner.clearNative({
          id: 'projection',
          runner: 'mar-agent',
          externalSessionId: native.id
        } as NodeAgentSession)
      ).resolves.toBeTypeOf('number');
      expect(releaseSessionResources).toHaveBeenCalledWith(native.id);
      expect(invalidate).toHaveBeenCalledExactlyOnceWith(native.id);

      const reopened = await JsonlSessionStore.open(home);
      await expect(reopened.read(native.id)).resolves.toHaveLength(1);
      await reopened.close();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
  it('projects persisted user images as controlled references and reads pixels on demand', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-agent-runner-input-image-home-'));
    const attachments = new RunAttachmentService(() => []);
    try {
      const prompt =
        'inspect\n' +
        serializeComposerTag('mar_attachments', {
          files: ['legacy.png', 'diagram.png'].map((name, index) => ({
            name,
            mime: 'image/png',
            path: `mar-attachment://00000000-0000-4000-8000-00000000000${index}/${name}`
          }))
        });
      const imageBase64 = Buffer.from('runner-image').toString('base64');
      const store = await JsonlSessionStore.open(home);
      const native = await store.createSession({ title: 'Image', workspace: '/workspace' });
      const images = await store.persistInputImages(native.id, [
        { name: 'diagram.png', mimeType: 'image/png', dataBase64: imageBase64 }
      ]);
      await store.append(native.id, {
        type: 'turn.user',
        payload: {
          prompt,
          images: [{ name: 'legacy.png', mimeType: 'image/png', byteSize: 3 }, ...images]
        },
        executionId: 'execution',
        turnId: 'turn'
      });
      await store.close();
      const session = {
        id: native.id,
        runner: 'mar-agent',
        externalSessionId: native.id,
        cwd: '/workspace',
        modelId: null,
        effort: null,
        access: null
      } as NodeAgentSession;
      const runner = new MarAgentRunner(home);
      runner.setGeneratedImageRegistrar((registeredSession, input) =>
        attachments.registerNative(registeredSession, input)
      );

      const page = await runner.readOfficialConversation(session, {});

      expect(page?.turns[0]?.items[0]?.payload).toMatchObject({
        text: prompt,
        attachmentFileIndexes: [null, 1],
        attachments: [
          {
            name: 'legacy.png',
            mime: 'image/png',
            byteSize: 3
          },
          {
            name: 'diagram.png',
            mime: 'image/png',
            byteSize: 12,
            runId: `native-history:${native.id}`,
            imageRef: expect.stringMatching(/^reader:/u)
          }
        ]
      });
      expect(page?.turns[0]?.items[0]?.payload).not.toHaveProperty('readable');
      expect(JSON.stringify(page)).not.toContain(imageBase64);
      const registered = (
        page!.turns[0]!.items[0]!.payload as { attachments: { imageRef?: string }[] }
      ).attachments;
      await expect(
        attachments.readNative(`native-history:${native.id}`, registered[1]!.imageRef!)
      ).resolves.toEqual({
        name: 'diagram.png',
        mime: 'image/png',
        dataBase64: imageBase64
      });
    } finally {
      attachments.dispose();
      await rm(home, { recursive: true, force: true });
    }
  });
  it('preserves a user title when an external session resumes as managed', async () => {
    const workspacePath = await realpath(await mkdtemp(join(tmpdir(), 'mar-title-workspace-')));
    const database = new NodeDatabase(':memory:', 'node-mar-agent-title');
    try {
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
          codex: { available: false },
          claudeCode: { available: false },
          marAgent: { available: true, version: '0.9.16' }
        }
      });
      const external: NodeAgentSession = {
        id: 'mar-agent-session',
        nodeId: 'node-mar-agent-title',
        workspaceId: workspace.id,
        runner: 'mar-agent',
        externalSessionId: 'mar-agent-session',
        nativeControl: 'EXTERNAL',
        cwd: workspace.path,
        modelId: 'coding',
        effort: 'high',
        access: 'full-access',
        customTitle: 'User-edited title',
        runnerTitle: 'Later generated title',
        pinnedAt: null,
        titleSource: 'CUSTOM',
        lastActivityAt: 1,
        createdAt: 1
      };
      const internals = connector as unknown as {
        externalSessionResumeService: {
          resume(session: NodeAgentSession, force?: boolean): Promise<NodeAgentSession | undefined>;
        };
        runtime: {
          setRunnerTitleFromNative(sessionId: string, title: string): NodeAgentSession;
        };
      };

      const resumed = await internals.externalSessionResumeService.resume(external, true);

      expect(resumed).toMatchObject({
        customTitle: 'User-edited title',
        runnerTitle: 'Later generated title',
        titleSource: 'CUSTOM'
      });
      expect(
        internals.runtime.setRunnerTitleFromNative(external.id, 'Another generated title')
      ).toMatchObject({
        customTitle: 'User-edited title',
        runnerTitle: 'Later generated title',
        titleSource: 'CUSTOM'
      });
    } finally {
      database.close();
      await rm(workspacePath, { recursive: true, force: true });
    }
  });
  it('preserves a user title when a metadata projection is promoted as managed', async () => {
    const workspacePath = await realpath(await mkdtemp(join(tmpdir(), 'mar-metadata-workspace-')));
    const database = new NodeDatabase(':memory:', 'node-mar-agent-metadata-title');
    try {
      const workspace = database.saveWorkspace({
        path: workspacePath,
        kind: 'DIRECTORY',
        gitSummary: null
      });
      database.saveNativeSessionMetadata({
        runner: 'mar-agent',
        externalSessionId: 'mar-agent-metadata-session',
        workspaceId: workspace.id,
        customTitle: 'Persisted user title',
        runnerTitle: 'Persisted generated title',
        modelId: 'coding',
        effort: 'high',
        access: 'full-access'
      });
      const connector = new NodeConnector({
        reconnect: false,
        database,
        capabilities: {
          platform: 'linux',
          architecture: 'x64',
          nodeVersion: process.version,
          codex: { available: false },
          claudeCode: { available: false },
          marAgent: { available: true, version: '0.9.16' }
        }
      });
      const internals = connector as unknown as {
        nativeSessionProjectionService: {
          createMetadataProjection(sessionId: string): Promise<NodeAgentSession | undefined>;
        };
        externalSessionResumeService: {
          resume(session: NodeAgentSession, force?: boolean): Promise<NodeAgentSession | undefined>;
        };
      };
      const external: NodeAgentSession = {
        id: 'mar-agent-metadata-session',
        nodeId: 'node-mar-agent-metadata-title',
        workspaceId: workspace.id,
        runner: 'mar-agent',
        externalSessionId: 'mar-agent-metadata-session',
        nativeControl: 'EXTERNAL',
        cwd: workspace.path,
        modelId: 'coding',
        effort: 'high',
        access: 'full-access',
        customTitle: 'Persisted user title',
        runnerTitle: 'Persisted generated title',
        pinnedAt: null,
        titleSource: 'CUSTOM',
        lastActivityAt: 1,
        createdAt: 1
      };

      const projected = await internals.nativeSessionProjectionService.createMetadataProjection(
        external.id
      );
      expect(projected).toMatchObject({
        modelId: 'coding',
        effort: 'high',
        access: 'full-access'
      });
      const resumed = await internals.externalSessionResumeService.resume(external, true);

      expect(resumed).toMatchObject({
        customTitle: 'Persisted user title',
        runnerTitle: 'Persisted generated title',
        titleSource: 'CUSTOM'
      });
    } finally {
      database.close();
      await rm(workspacePath, { recursive: true, force: true });
    }
  });
  it('reads the generated native title for managed-session synchronization', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-agent-runner-title-home-'));
    try {
      const store = await JsonlSessionStore.open(home);
      const native = await store.createSession({ workspace: '/workspace' });
      await store.updateTitle(native.id, 'Generated project title');
      await store.close();
      const runner = new MarAgentRunner(home);

      await expect(
        runner.readManagedRunnerTitle(
          {
            id: native.id,
            runner: 'mar-agent',
            externalSessionId: native.id,
            cwd: '/workspace'
          } as NodeAgentSession,
          native.id
        )
      ).resolves.toBe('Generated project title');
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
  it('returns unknown when the persisted session catalog cannot be opened', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-agent-runner-invalid-home-'));
    const invalidHome = join(home, 'not-a-directory');
    let runner: MarAgentRunner | undefined;
    let restore = () => {};
    try {
      await writeFile(invalidHome, 'file');
      runner = new MarAgentRunner(invalidHome);
      runner.configureModels([
        {
          id: 'coding',
          name: 'Coding',
          protocol: 'OPENAI_RESPONSES',
          baseUrl: 'https://gateway.example.test',
          modelId: 'provider-coding',
          contextWindowTokens: 200000,
          maxOutputTokens: 16384,
          inputCapabilities: ['TEXT'],
          outputCapabilities: ['TEXT'],
          reasoningEfforts: ['high'],
          hostedWebSearch: false,
          enabled: true,
          sortOrder: 0
        }
      ]);

      const opens = vi.spyOn(RuntimeJsonlSessionStore, 'open');
      restore = () => opens.mockRestore();
      const read = () =>
        runner!.readContextUsage({
          id: 'session',
          nodeId: 'node',
          workspaceId: 'workspace',
          runner: 'mar-agent',
          externalSessionId: 'session',
          nativeControl: 'EXTERNAL',
          cwd: '/workspace',
          modelId: 'coding',
          effort: 'high',
          access: 'full-access',
          customTitle: null,
          runnerTitle: null,
          pinnedAt: null,
          titleSource: 'RUNNER',
          lastActivityAt: 0,
          createdAt: 0
        });
      await expect(read()).resolves.toBeUndefined();
      await expect(read()).resolves.toBeUndefined();
      expect(opens).toHaveBeenCalledTimes(2);
    } finally {
      await runner?.stop();
      restore();
      await rm(home, { recursive: true, force: true });
    }
  });
  it('forwards the installed Compact baseline without using Compact request usage', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-agent-runner-usage-home-'));
    let runner: MarAgentRunner | undefined;
    let restore = () => {};
    try {
      const store = await JsonlSessionStore.open(home);
      const native = await store.createSession({ workspace: '/workspace' });
      await store.append(native.id, {
        type: 'usage.updated',
        payload: {
          type: 'usage.updated',
          eventId: 'usage',
          sequence: 1,
          timestamp: '2026-01-01T00:00:00.000Z',
          sessionId: native.id,
          executionId: 'execution',
          turnId: 'turn',
          inputTokens: 2500,
          contextInputTokens: 12500
        },
        executionId: 'execution',
        turnId: 'turn'
      });
      await store.append(native.id, {
        type: 'usage.updated',
        payload: {
          type: 'usage.updated',
          purpose: 'compact',
          eventId: 'compact-usage',
          sequence: 2,
          timestamp: '2026-01-01T00:00:00.500Z',
          sessionId: native.id,
          executionId: 'execution',
          turnId: 'turn',
          inputTokens: 75_000,
          contextInputTokens: 75_000
        },
        executionId: 'execution',
        turnId: 'turn'
      });
      await store.close();
      runner = new MarAgentRunner(home);
      runner.configureModels([
        {
          id: 'coding',
          name: 'Coding',
          protocol: 'OPENAI_RESPONSES',
          baseUrl: 'https://gateway.example.test',
          modelId: 'provider-coding',
          contextWindowTokens: 200000,
          maxOutputTokens: 16384,
          inputCapabilities: ['TEXT'],
          outputCapabilities: ['TEXT'],
          reasoningEfforts: ['high'],
          hostedWebSearch: false,
          enabled: true,
          sortOrder: 0
        }
      ]);
      const session = {
        id: native.id,
        nodeId: 'node',
        workspaceId: 'workspace',
        runner: 'mar-agent',
        externalSessionId: native.id,
        nativeControl: 'EXTERNAL',
        cwd: '/workspace',
        modelId: 'coding',
        effort: 'high',
        access: 'full-access',
        customTitle: null,
        runnerTitle: null,
        pinnedAt: null,
        titleSource: 'RUNNER',
        lastActivityAt: 0,
        createdAt: 0
      } as const;

      const opens = vi.spyOn(RuntimeJsonlSessionStore, 'open');
      const closes = vi.spyOn(RuntimeJsonlSessionStore.prototype, 'close');
      restore = () => {
        opens.mockRestore();
        closes.mockRestore();
      };
      await expect(runner.readContextUsage(session)).resolves.toEqual({
        model: 'provider-coding',
        usedTokens: 12500,
        maxTokens: 200000,
        gcCount: 0,
        gcReclaimedTokens: 0
      });

      const compacted = await JsonlSessionStore.open(home);
      await compacted.append(native.id, {
        type: 'context.gc.completed',
        payload: {
          generation: 1,
          trigger: { usageSequence: 1, contextInputTokens: 12500, modelId: 'coding' },
          metrics: { reclaimedTokens: 99999 }
        }
      });
      await expect(runner.readContextUsage(session)).resolves.toMatchObject({
        gcCount: 1,
        usedTokens: 12500
      });
      await compacted.append(native.id, {
        type: 'usage.updated',
        payload: {
          type: 'usage.updated',
          eventId: 'post-gc-usage',
          sequence: 2,
          timestamp: '2026-01-01T00:00:00.000Z',
          sessionId: native.id,
          executionId: 'execution',
          inputTokens: 12000,
          contextInputTokens: 12000
        }
      });
      await expect(runner.readContextUsage(session)).resolves.toEqual({
        model: 'provider-coding',
        usedTokens: 12000,
        maxTokens: 200000,
        gcCount: 1,
        gcReclaimedTokens: 500
      });
      await compacted.compact(native.id, {
        executionId: 'execution',
        summary: 'Start a new GC counting window.'
      });
      await compacted.append(native.id, {
        type: 'context.compacted',
        payload: {
          type: 'context.compacted',
          compactionId: 'compact',
          eventId: 'compact',
          sequence: 3,
          timestamp: '2026-01-01T00:00:01.000Z',
          sessionId: native.id,
          executionId: 'execution',
          turnId: 'turn',
          retainedContext: false
        },
        executionId: 'execution',
        turnId: 'turn'
      });
      await compacted.append(native.id, {
        type: 'usage.updated',
        payload: {
          type: 'usage.updated',
          purpose: 'compact',
          eventId: 'compact-usage-after-install',
          sequence: 4,
          timestamp: '2026-01-01T00:00:02.000Z',
          sessionId: native.id,
          executionId: 'execution',
          turnId: 'turn',
          inputTokens: 75_000,
          contextInputTokens: 75_000
        },
        executionId: 'execution',
        turnId: 'turn'
      });
      await compacted.close();

      const estimate = await runner.readContextUsage(session);
      expect(estimate).toEqual({
        model: 'provider-coding',
        usedTokens: expect.any(Number),
        maxTokens: 200000,
        gcCount: 0,
        gcReclaimedTokens: 0
      });
      expect(estimate!.usedTokens).toBeGreaterThan(0);
      expect(estimate!.usedTokens).toBeLessThan(12000);

      // An event-only legacy completion must not reuse an earlier Compact's checkpoint.
      const retained = await JsonlSessionStore.open(home);
      await retained.append(native.id, {
        type: 'context.compacted',
        payload: {
          type: 'context.compacted',
          compactionId: 'compact-with-tail',
          eventId: 'compact-with-tail',
          sequence: 5,
          timestamp: '2026-01-01T00:00:03.000Z',
          sessionId: native.id,
          executionId: 'legacy-execution',
          turnId: 'turn',
          retainedContext: true
        },
        executionId: 'legacy-execution',
        turnId: 'turn'
      });
      await retained.close();
      await expect(runner.readContextUsage(session)).resolves.toBeUndefined();
      expect(opens).toHaveBeenCalledTimes(1);
      expect(closes).not.toHaveBeenCalled();
      await runner.stop();
      expect(closes).toHaveBeenCalledTimes(1);
    } finally {
      await runner?.stop();
      restore();
      await rm(home, { recursive: true, force: true });
    }
  });
  it('publishes only enabled conversation model configurations with direct tool execution', () => {
    const runner = new MarAgentRunner();
    runner.configureModels([
      {
        id: 'coding',
        name: 'Coding',
        protocol: 'ANTHROPIC_MESSAGES',
        baseUrl: 'https://gateway.example.test',
        modelId: 'coding',
        contextWindowTokens: 200000,
        maxOutputTokens: 16384,
        inputCapabilities: ['TEXT'],
        outputCapabilities: ['TEXT'],
        reasoningEfforts: ['high'],
        defaultReasoningEffort: 'high',
        hostedWebSearch: false,
        enabled: true,
        sortOrder: 0
      },
      {
        id: 'without-reasoning',
        name: 'Without reasoning',
        protocol: 'OPENAI_RESPONSES',
        baseUrl: 'https://gateway.example.test',
        modelId: 'without-reasoning',
        contextWindowTokens: 128000,
        maxOutputTokens: 8192,
        inputCapabilities: ['TEXT'],
        outputCapabilities: ['TEXT'],
        reasoningEfforts: [],
        defaultReasoningEffort: 'medium',
        hostedWebSearch: false,
        enabled: true,
        sortOrder: 1
      },
      {
        id: 'auxiliary',
        name: 'Auxiliary',
        conversationModel: false,
        protocol: 'ANTHROPIC_MESSAGES',
        baseUrl: 'https://gateway.example.test',
        modelId: 'auxiliary',
        contextWindowTokens: 200000,
        maxOutputTokens: 16384,
        inputCapabilities: ['TEXT'],
        outputCapabilities: ['TEXT'],
        reasoningEfforts: [],
        defaultReasoningEffort: 'medium',
        hostedWebSearch: false,
        enabled: true,
        sortOrder: 2
      },
      {
        id: 'malformed',
        name: 'Malformed',
        protocol: 'OPENAI_RESPONSES'
      }
    ]);
    const capabilities = unavailableCapabilities();
    const profile = runner.profile(capabilities);
    expect(profile?.models.map((model) => model.id)).toEqual(['coding', 'without-reasoning']);
    expect(profile?.models[1]?.supportedEfforts).toEqual([]);
    expect(profile?.models.map((model) => model.defaultEffort)).toEqual(['high', 'medium']);
    expect(
      runner.supportsConfiguration({
        runner: 'mar-agent',
        modelId: 'without-reasoning',
        effort: '',
        access: 'full-access'
      })
    ).toBe(false);
    expect(
      runner.supportsConfiguration({
        runner: 'mar-agent',
        modelId: 'without-reasoning',
        effort: 'high',
        access: 'full-access'
      })
    ).toBe(false);
    expect(profile?.capabilities).toContain('turn.start');
    expect(profile?.capabilities).not.toContain('goal');
    expect(profile?.commands).toContainEqual(
      expect.objectContaining({ id: 'prune', interaction: 'IMMEDIATE_ACTION' })
    );
    expect(profile?.commands).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'goal',
          runner: 'mar-agent',
          label: '/goal',
          stateLabel: 'Goal',
          description: 'Enter persistent Goal mode.',
          inputHint: '/goal',
          source: 'MAR_RUNTIME',
          interaction: 'TOGGLE',
          available: true,
          reasonCode: null
        })
      ])
    );
    expect(profile?.accessOptions.map((access) => access.id)).toEqual(['auto', 'full-access']);
    expect(runner.defaultConfiguration()).toMatchObject({
      modelId: 'coding',
      effort: 'high',
      access: 'auto'
    });
    expect(
      runner.supportsConfiguration({
        runner: 'mar-agent',
        modelId: 'coding',
        effort: 'high',
        access: 'auto'
      })
    ).toBe(true);
    expect(
      profile?.accessOptions.find((access) => access.id === 'full-access')?.description
    ).toContain('without per-call Agent approval');
    expect(profile?.capabilities).not.toContain('approval');
    expect(() =>
      runner.presentSession(
        {
          id: 'bootstrap',
          nodeId: 'node',
          workspaceId: 'workspace',
          runner: 'mar-agent',
          externalSessionId: null,
          nativeControl: 'MAR_MANAGED',
          cwd: '/workspace',
          modelId: 'coding',
          effort: 'high',
          access: 'full-access',
          customTitle: null,
          runnerTitle: null,
          pinnedAt: null,
          titleSource: 'AUTO',
          lastActivityAt: 0,
          createdAt: 0
        },
        capabilities,
        { hasActiveRun: false, commandStates: [] }
      )
    ).not.toThrow();
    expect(
      runner.presentSession(
        {
          id: 'bootstrap',
          nodeId: 'node',
          workspaceId: 'workspace',
          runner: 'mar-agent',
          externalSessionId: null,
          nativeControl: 'MAR_MANAGED',
          cwd: '/workspace',
          modelId: 'coding',
          effort: 'high',
          access: 'full-access',
          customTitle: null,
          runnerTitle: null,
          pinnedAt: null,
          titleSource: 'AUTO',
          lastActivityAt: 0,
          createdAt: 0
        },
        capabilities,
        { hasActiveRun: false, commandStates: [] }
      ).runtime.capabilities
    ).toEqual(expect.arrayContaining(['turn.start', 'approval.respond', 'user-input.respond']));
  });
});
