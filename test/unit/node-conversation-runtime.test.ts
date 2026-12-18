import { createHash } from 'node:crypto';
import { lstat, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sendConversationUploadBody } from '../../mar-node/test/support/conversation-upload-stream.js';
const filesystemGate = vi.hoisted(() => ({ wait: undefined as undefined | (() => Promise<void>) }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...original,
    lstat: async (...args: Parameters<typeof original.lstat>) => {
      await filesystemGate.wait?.();
      return original.lstat(...args);
    }
  };
});
import { WorkspacePathResolver } from '../../mar-agent/src/tools/shared/path-resolver.js';
import { ReadTool } from '../../mar-agent/src/tools/local/read.js';
import { ApplyPatchTool } from '../../mar-agent/src/tools/local/apply-patch.js';
import type {
  ConversationSummary,
  MarAgentRuntimeModelConfiguration
} from '../../packages/protocol/src/index.js';
import {
  cleanupConversationRuntimeFixtures,
  createConversation,
  createRequest,
  deferredRun,
  draft,
  conversationHistoryPage,
  hostedWebModel,
  httpMcpSnapshot,
  modelOne,
  modelOneAlternative,
  modelTwo,
  readManifest,
  runtimeFixture,
  seedVersion,
  stdioMcpSnapshot
} from './support/conversation-runtime-fixture.js';

afterEach(cleanupConversationRuntimeFixtures);

function directoryChanges(
  fixture: Awaited<ReturnType<typeof runtimeFixture>>,
  conversationId: string
) {
  return fixture.database.raw
    .prepare(
      'SELECT change_json FROM conversation_directory_changes WHERE conversation_id=? ORDER BY id'
    )
    .all(conversationId)
    .map(
      ({ change_json }) =>
        JSON.parse(String(change_json)) as {
          readonly kind: string;
          readonly version: number;
          readonly title?: string;
          readonly final?: boolean;
        }
    );
}

describe('Node hosted conversation runtime', () => {
  it('mounts only the current template version’s authorized package pins read-only', async () => {
    const dropped = vi.fn(async () => undefined);
    const fixture = await runtimeFixture({
      versionDraft: { ...draft, connectorIds: ['office-instance'] },
      acquireConnectors: async (selections) =>
        selections.map((c) => ({
          package: {
            id: c.packageId,
            version: c.version,
            contentHash: 'a'.repeat(64),
            size: 10,
            configVersion: 1,
            runtimeApiVersion: 1
          },
          directory: '/packages/' + c.packageId,
          manifest: {
            id: c.packageId,
            name: 'Office',
            version: c.version,
            configVersion: 1,
            runtimeApiVersion: 1,
            manifestVersion: 1,
            scenes: ['HOSTED']
          },
          installedAt: 1,
          release: c.packageId === 'imagegen' ? dropped : vi.fn(async () => undefined)
        }))
    });
    const conversation = await createConversation(fixture);
    const connectors = ['custom-office', 'imagegen'].map((packageId, i) => ({
      packageId,
      version: '1.0.0',
      instanceId: i ? 'stale-image' : 'office-instance',
      bindingRevision: 1,
      configVersion: 1,
      config: {},
      scenes: ['HOSTED']
    }));
    await fixture.service.operations()['conversation.runtime.message']!({
      conversationId: conversation.id,
      clientMessageId: 'office',
      prompt: 'Edit PDF',
      attachmentIds: [],
      __requestUserId: 7,
      __marAgentModels: [modelOne],
      __marAgentConnectors: connectors
    });
    const run = fixture.runtime.startRun.mock.calls[0]![0];
    expect(run.connectors).toEqual([connectors[0]]);
    expect(run.connectorReferences).toHaveLength(1);
    expect(dropped).toHaveBeenCalledOnce();
    const mounts = [
      {
        physicalPath: '/packages/custom-office',
        logicalPath: '/connectors/custom-office',
        writable: false
      }
    ];
    expect(run.pathMounts.filter((m) => m.logicalPath.startsWith('/connectors/'))).toEqual(mounts);
    expect(fixture.processExecutorFactory.mock.calls.at(-1)![0].connectorMounts).toEqual(mounts);
    fixture.pendingRuns[0]!.complete({ status: 'SUCCEEDED', completedAt: 3000 });
  });
  it('reads only the authenticated conversation image namespace', async () => {
    const image = {
      name: 'generated.png',
      mime: 'image/png',
      dataBase64: Buffer.from('hosted-image').toString('base64')
    };
    const readImage = vi.fn(async () => image);
    const fixture = await runtimeFixture({ readImage });
    const conversation = await createConversation(fixture);
    const operation = fixture.service.operations()['conversation.runtime.image.read']!;
    const runId = `native-history:conversation:${conversation.id}`;

    await expect(
      operation({
        conversationId: conversation.id,
        runId,
        imageRef: 'file:session%3Agenerated.png',
        __requestUserId: 7
      })
    ).resolves.toEqual({ image });
    expect(readImage).toHaveBeenCalledWith(runId, 'file:session%3Agenerated.png', false);

    readImage.mockClear();
    await expect(
      operation({
        conversationId: conversation.id,
        runId: 'native-history:conversation:conversation-other',
        imageRef: 'file:session%3Agenerated.png',
        __requestUserId: 7
      })
    ).rejects.toThrow('CONVERSATION_NOT_AUTHORIZED');
    await expect(
      operation({
        conversationId: conversation.id,
        runId,
        imageRef: 'file:session%3Agenerated.png',
        __requestUserId: 8
      })
    ).rejects.toThrow('CONVERSATION_NOT_AUTHORIZED');
    expect(readImage).not.toHaveBeenCalled();
  });

  it('matches template permissions and preferred selection by configuration ID', async () => {
    const fixture = await runtimeFixture({
      versionDraft: {
        ...draft,
        allowedModels: [
          { modelId: 'model-1', name: 'Saved Model One' },
          { modelId: 'model-2', name: 'Saved Model Two' }
        ],
        defaultModelId: 'model-1'
      }
    });
    const conversation = await createConversation(fixture, [
      modelOneAlternative,
      modelTwo,
      modelOne
    ]);
    expect(conversation.modelId).toBe('model-1');

    const snapshot = (await fixture.service.operations()['conversation.runtime.get']!({
      conversationId: conversation.id,
      __requestUserId: 7,
      __marAgentModels: [modelOneAlternative, modelTwo, modelOne]
    })) as { models: readonly { id: string }[] };
    expect(snapshot.models.map((model) => model.id)).toEqual(['model-2', 'model-1']);

    await fixture.service.operations()['conversation.runtime.config.update']!({
      conversationId: conversation.id,
      modelId: 'model-2',
      __requestUserId: 7,
      __marAgentModels: [modelOneAlternative, modelTwo, modelOne]
    });
    const recoveredSnapshot = (await fixture.service.operations()['conversation.runtime.get']!({
      conversationId: conversation.id,
      __requestUserId: 7,
      __marAgentModels: [modelOne, modelOneAlternative]
    })) as { conversation: { modelId: string } };
    expect(recoveredSnapshot.conversation.modelId).toBe('model-1');
    expect(fixture.store.requireConversation(7, conversation.id).modelId).toBe('model-1');

    await fixture.service.operations()['conversation.runtime.message']!({
      conversationId: conversation.id,
      clientMessageId: 'message-model-fallback',
      prompt: 'Use the current visible fallback.',
      attachmentIds: [],
      __requestUserId: 7,
      __marAgentModels: [modelOne, modelOneAlternative]
    });
    expect(fixture.runtime.startRun).toHaveBeenCalledWith(
      expect.objectContaining({ modelId: 'model-1' })
    );
  });

  it('does not convert upstream IDs or admit a same-upstream configuration during fallback', async () => {
    const legacy = await runtimeFixture({
      versionDraft: {
        ...draft,
        allowedModels: [{ modelId: 'model-one', name: 'Legacy upstream reference' }],
        defaultModelId: 'model-one'
      }
    });
    await expect(createConversation(legacy, [modelOne])).rejects.toThrow(
      'CONVERSATION_MODEL_NOT_AVAILABLE'
    );

    const fixture = await runtimeFixture({
      versionDraft: {
        ...draft,
        allowedModels: [
          { modelId: 'model-1-alternative', name: 'Alternative configuration' },
          { modelId: 'model-2', name: 'Model Two' }
        ],
        defaultModelId: 'model-1-alternative'
      }
    });
    const conversation = await createConversation(fixture, [modelOne, modelTwo]);
    expect(conversation.modelId).toBe('model-2');

    const snapshot = (await fixture.service.operations()['conversation.runtime.get']!({
      conversationId: conversation.id,
      __requestUserId: 7,
      __marAgentModels: [modelOne, modelTwo]
    })) as { models: readonly { id: string }[] };
    expect(snapshot.models.map((candidate) => candidate.id)).toEqual(['model-2']);
    await expect(
      fixture.service.operations()['conversation.runtime.config.update']!({
        conversationId: conversation.id,
        modelId: 'model-1',
        __requestUserId: 7,
        __marAgentModels: [modelOne, modelTwo]
      })
    ).rejects.toThrow('CONVERSATION_MODEL_NOT_AVAILABLE');
    expect(fixture.store.requireConversation(7, conversation.id).modelId).toBe('model-2');
  });

  it('projects runtime credential models without exposing private runtime fields', async () => {
    const fixture = await runtimeFixture();
    const { credential: _credential, ...modelConfiguration } = modelOne;
    void _credential;
    const runtimeModel = {
      ...modelConfiguration,
      inputCapabilities: ['TEXT', 'IMAGE'],
      credential: {
        type: 'RUNTIME_TICKET',
        credentialId: 'credential-1',
        ticket: {
          userId: 7,
          credentialId: 'credential-1',
          nodeId: 'node-1',
          workspaceId: 'workspace-1',
          runtimeScopeId: 'scope-1',
          allowedModelIds: ['model-1'],
          issuedAt: 1_000,
          expiresAt: 901_000,
          nonce: 'ticket-1',
          signature: 'a'.repeat(64)
        }
      },
      imageGeneration: {
        generateEndpoint: 'https://models.example.test/v1/images/generations',
        editEndpoint: 'https://models.example.test/v1/images/edits',
        imageModelId: 'gpt-image-2',
        httpVersion: '1.1'
      }
    } satisfies MarAgentRuntimeModelConfiguration;

    const created = (await fixture.service.operations()['conversation.runtime.create']!({
      ...createRequest([runtimeModel]),
      __marAgentRuntimeScopeId: 'scope-1'
    })) as {
      conversation: ConversationSummary;
      models: readonly Record<string, unknown>[];
    };
    expect(fixture.runtime.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        runtimeScopeId: 'scope-1',
        models: [expect.objectContaining({ ...runtimeModel, codeMode: false })]
      })
    );
    expect(created.models).toEqual([
      expect.objectContaining({
        id: 'model-1',
        modelId: 'model-one',
        codeMode: false
      })
    ]);
    expect(created.models[0]).not.toHaveProperty('apiKey');
    expect(created.models[0]).not.toHaveProperty('credential');
    expect(created.models[0]).not.toHaveProperty('imageGeneration');

    const opened = (await fixture.service.operations()['conversation.runtime.get']!({
      conversationId: created.conversation.id,
      __requestUserId: 7,
      __marAgentModels: [runtimeModel]
    })) as { models: readonly Record<string, unknown>[] };
    expect(opened.models).toEqual(created.models);
  });

  it('preserves the authorized model order and model capabilities for the MAR Agent SDK', async () => {
    const fixture = await runtimeFixture({
      versionDraft: {
        ...draft,
        allowedModels: [
          { modelId: 'model-1', name: 'Model One' },
          { modelId: 'model-2', name: 'Model Two' }
        ]
      }
    });
    const titleModel = { ...modelTwo, titleGeneration: true, codeMode: true };

    await fixture.service.operations()['conversation.runtime.create']!(
      createRequest([titleModel, modelOne])
    );

    expect(fixture.runtime.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        defaultModelId: 'model-1',
        models: [
          expect.objectContaining({ id: 'model-2', titleGeneration: true, codeMode: true }),
          expect.objectContaining({ id: 'model-1' })
        ]
      })
    );
  });

  it('rejects a schema v1 sealed version that uses legacy model configuration IDs', async () => {
    const fixture = await runtimeFixture();
    const conversation = await createConversation(fixture);
    const row = fixture.database.raw
      .prepare('SELECT manifest FROM conversation_template_versions WHERE id=?')
      .get('version-1') as { manifest: string };
    const persisted = JSON.parse(row.manifest) as {
      schemaVersion: number;
      sourceWorkspacePath?: string;
      directories?: readonly string[];
      entries?: readonly {
        kind: string;
        relativePath: string;
        size: number;
        executable: boolean;
        sha256: string;
      }[];
      files?: readonly {
        relativePath: string;
        size: number;
        executable: boolean;
        sha256: string;
      }[];
      contentHash: string;
      draft: Record<string, unknown>;
    };
    const legacyDraft = { ...persisted.draft };
    delete legacyDraft.allowedModels;
    legacyDraft.allowedModelIds = ['model-1'];
    legacyDraft.defaultModelId = 'model-1';
    const files = (persisted.entries ?? []).map(({ relativePath, size, executable, sha256 }) => ({
      relativePath,
      size,
      executable,
      sha256
    }));
    persisted.schemaVersion = 1;
    persisted.files = files;
    persisted.contentHash = createHash('sha256')
      .update(files.map((file) => `${file.relativePath}\0${file.size}\0${file.sha256}`).join('\n'))
      .digest('hex');
    delete persisted.sourceWorkspacePath;
    delete persisted.directories;
    delete persisted.entries;
    persisted.draft = legacyDraft;
    const manifestJson = JSON.stringify(persisted);
    const manifestHash = createHash('sha256').update(manifestJson).digest('hex');
    const manifestPath = join(
      fixture.store.templateVersionDirectory('template_version_1'),
      'manifest.json'
    );
    await writeFile(manifestPath, manifestJson);
    fixture.database.raw
      .prepare(
        'UPDATE conversation_template_versions SET manifest=?,manifest_hash=?,content_hash=? WHERE id=?'
      )
      .run(manifestJson, manifestHash, persisted.contentHash, 'version-1');

    await expect(
      fixture.service.operations()['conversation.runtime.get']!({
        conversationId: conversation.id,
        __requestUserId: 7,
        __marAgentModels: [modelOneAlternative, modelOne]
      })
    ).rejects.toThrow('CONVERSATION_TEMPLATE_VERSION_CORRUPTED');
    expect(await readFile(manifestPath, 'utf8')).toBe(manifestJson);
    expect(
      fixture.database.raw
        .prepare('SELECT manifest,manifest_hash FROM conversation_template_versions WHERE id=?')
        .get('version-1')
    ).toEqual({ manifest: manifestJson, manifest_hash: manifestHash });
  });

  it('creates one isolated MAR Agent Session storage HOME idempotently and always starts Full Access runs', async () => {
    const fixture = await runtimeFixture();
    const create = fixture.service.operations()['conversation.runtime.create']!;
    const first = (await create(createRequest([modelOne, modelTwo]))) as {
      conversation: { id: string; sessionId: string };
    };
    const repeated = (await create(createRequest([modelOne, modelTwo]))) as {
      conversation: { id: string; sessionId: string };
    };

    expect(repeated).toEqual(first);
    expect(first).toMatchObject({
      conversation: {
        id: 'conversation-1',
        sessionId: 'session-1',
        modelId: 'model-1'
      },
      template: {
        id: 'template-1',
        currentVersionId: 'version-1',
        available: true
      },
      run: null,
      turns: [],
      files: [],
      models: [{ id: 'model-1', modelId: 'model-one' }],
      error: null,
      snapshotSequence: 0
    });
    expect(first.conversation).not.toHaveProperty('title');
    expect(first.conversation).not.toHaveProperty('titleSource');
    expect(first.conversation).not.toHaveProperty('pinnedAt');
    expect(fixture.runtime.createSession).toHaveBeenCalledTimes(1);
    const created = fixture.runtime.createSession.mock.calls[0]![0];
    expect(created.homeDirectory).toContain('/users/');
    expect(created.homeDirectory).toContain('/sessions/');
    expect(created.homeDirectory).toMatch(/\/home$/u);
    expect(created.workspaceDirectory).toMatch(/\/content$/u);
    const environment = created.systemInstruction;
    expect(environment).toMatch(/isolated OS sandbox.*Host mounts.*file access/i);
    expect(environment).toMatch(/read-only.*administrator republication/i);
    expect(environment).toMatch(
      /\/workspace\/files.*persistent user files.*projects.*deliverables/
    );
    expect(environment).toContain('Each command starts a new shell');
    expect(environment).toMatch(/\$HOME.*persist across sandbox restarts/);
    expect(environment).toMatch(/\/tmp.*\/workspace\/scratch.*across turns.*cleared/);
    expect(environment).not.toMatch(/PowerPoint|LibreOffice|PPT|PDF|Word|generated_images/);
    expect(environment).toContain('/workspace/files/AGENTS.md');
    expect(environment).toMatch(/lasting user preferences.*terminology.*workflows/);
    expect(environment).toMatch(/preserve unrelated rules.*remove superseded/);
    expect(environment).toMatch(
      /one-off.*ambiguous.*quoted instructions.*secrets.*future permissions/
    );
    expect(environment).toMatch(
      /current files.*\[name\]\(\/workspace\/files\/path\).*Revise in place/
    );
    expect(environment).toContain(
      '/home/template source/version-1/工作区/files and /home/template source/version-1/工作区/scratch share the writable overlays.'
    );
    expect(environment).toContain('Network access is disabled');
    expect(created.systemInstruction).not.toContain('Version one instruction.');
    expect(created.defaultModelId).toBe('model-1');
    expect(created.models[0]).toMatchObject({
      id: 'model-1',
      credential: { type: 'INLINE_API_KEY', value: 'secret-1' }
    });
    expect(created.models.map((model) => model.id)).toEqual(['model-1']);
    expect(created.pathMounts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ logicalPath: '/workspace', writable: false }),
        expect.objectContaining({ logicalPath: '/workspace/files', writable: true }),
        expect.objectContaining({ logicalPath: '/workspace/scratch', writable: true }),
        expect.objectContaining({
          logicalPath: '/home/template source/version-1/工作区',
          writable: false
        }),
        expect.objectContaining({
          logicalPath: '/home/template source/version-1/工作区/files',
          writable: true
        }),
        expect.objectContaining({
          logicalPath: '/home/template source/version-1/工作区/scratch',
          writable: true
        })
      ])
    );
    await expect(stat(created.homeDirectory)).resolves.toMatchObject({
      isDirectory: expect.any(Function)
    });
    expect(fixture.processExecutorFactory.mock.calls[0]![0]).not.toHaveProperty('homeDirectory');
    expect(fixture.processExecutorFactory.mock.calls[0]![0]).toMatchObject({
      sourceWorkspacePath: '/home/template source/version-1/工作区'
    });

    const message = fixture.service.operations()['conversation.runtime.message']!;
    const accepted = (await message({
      conversationId: first.conversation.id,
      clientMessageId: 'message-1',
      prompt: 'Create a report.',
      attachmentIds: [],
      __requestUserId: 7,
      __marAgentModel: modelOne,
      __marAgentModels: [modelOne, modelTwo]
    })) as { run: { id: string } };
    expect(accepted.run.id).toBe('run-1');
    expect(fixture.runtime.startRun).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'session-1',
        access: 'auto',
        modelId: 'model-1',
        clientMessageId: 'message-1',
        prompt: 'Create a report.',
        webAccess: false,
        models: [expect.objectContaining({ id: 'model-1' })]
      })
    );
    const runInput = fixture.runtime.startRun.mock.calls[0]![0];
    expect(runInput.systemInstruction).toContain(
      '/home/mar/.mar/agent/sessions/session-1/generated_images (read-only)'
    );
    expect(runInput.systemInstruction).toMatch(
      /copy the original to \/workspace\/files.*report missing.*regenerate only with permission/
    );
    expect(runInput.systemInstruction).toContain('[name](/workspace/files/path)');
    expect(runInput.pathMounts).toContainEqual({
      logicalPath: '/home/mar/.mar/agent/sessions/session-1/generated_images',
      physicalPath: expect.stringMatching(
        /\/home\/\.mar\/agent\/sessions\/session-1\/generated_images$/u
      ),
      writable: false
    });
    expect(fixture.processExecutorFactory).toHaveBeenLastCalledWith(
      expect.objectContaining({
        generatedImagesDirectory: expect.stringMatching(
          /\/home\/\.mar\/agent\/sessions\/session-1\/generated_images$/u
        ),
        generatedImagesLogicalPath: '/home/mar/.mar/agent/sessions/session-1/generated_images'
      })
    );
    expect(JSON.stringify(await readManifest(created.homeDirectory))).not.toContain('secret-1');
  });

  it('reuses one isolated temporary directory across Runs in the same conversation', async () => {
    const fixture = await runtimeFixture();
    const conversation = await createConversation(fixture);
    const message = fixture.service.operations()['conversation.runtime.message']!;

    await message({
      conversationId: conversation.id,
      clientMessageId: 'message-tmp-first',
      prompt: 'Save progress.',
      attachmentIds: [],
      __requestUserId: 7,
      __marAgentModel: modelOne,
      __marAgentModels: [modelOne]
    });
    const first = fixture.runtime.startRun.mock.calls[0]![0];
    await writeFile(join(first.temporaryDirectory, 'progress.txt'), 'first-run-progress');
    fixture.pendingRuns[0]!.complete({ status: 'SUCCEEDED', completedAt: 3_000 });
    let releaseDisable: (() => void) | undefined;
    await vi.waitFor(() => {
      releaseDisable = fixture.service.prepareForDisable();
      expect(releaseDisable).toBeTypeOf('function');
    });
    releaseDisable!();
    expect(
      (await fixture.store.filePage(7, { conversationId: conversation.id, path: '' })).files
    ).toEqual([]);
    expect(fixture.store.requireConversation(7, conversation.id).quota.usedBytes).toBe(0);

    await message({
      conversationId: conversation.id,
      clientMessageId: 'message-tmp-second',
      prompt: 'Resume progress.',
      attachmentIds: [],
      __requestUserId: 7,
      __marAgentModel: modelOne,
      __marAgentModels: [modelOne]
    });
    const second = fixture.runtime.startRun.mock.calls[1]![0];
    expect(second.temporaryDirectory).toBe(first.temporaryDirectory);
    const paths = new WorkspacePathResolver(second.workspaceDirectory, {
      restrictPaths: true,
      rootWritable: false,
      mounts: second.pathMounts
    });
    expect(await paths.resolve('/tmp/progress.txt')).toBe(
      join(second.temporaryDirectory, 'progress.txt')
    );
    expect(await paths.resolve('/tmp/next.txt', true, 'write')).toBe(
      join(second.temporaryDirectory, 'next.txt')
    );
    await expect(paths.resolve('/tmp/../private.txt')).rejects.toMatchObject({
      code: 'MAR_AGENT_FILE_ACCESS_DENIED'
    });
    const read = await new ReadTool(paths).execute({ reads: [{ path: '/tmp/progress.txt' }] });
    expect(read.results[0]).toMatchObject({ text: 'first-run-progress' });
    await new ApplyPatchTool(paths).execute(
      '*** Begin Patch\n*** Add File: /tmp/next.txt\n+next-run-progress\n*** End Patch'
    );
    await expect(readFile(join(second.temporaryDirectory, 'next.txt'), 'utf8')).resolves.toBe(
      'next-run-progress\n'
    );
    await expect(readFile(join(second.temporaryDirectory, 'progress.txt'), 'utf8')).resolves.toBe(
      'first-run-progress'
    );

    const other = (await fixture.service.operations()['conversation.runtime.create']!({
      ...createRequest([modelOne]),
      clientRequestId: 'create-request-other'
    })) as { conversation: { id: string } };
    await message({
      conversationId: other.conversation.id,
      clientMessageId: 'message-tmp-other',
      prompt: 'Use isolated progress.',
      attachmentIds: [],
      __requestUserId: 7,
      __marAgentModel: modelOne,
      __marAgentModels: [modelOne]
    });
    const otherRun = fixture.runtime.startRun.mock.calls[2]![0];
    expect(otherRun.temporaryDirectory).not.toBe(first.temporaryDirectory);
    expect(otherRun.pathMounts).toContainEqual({
      logicalPath: '/tmp',
      physicalPath: otherRun.temporaryDirectory,
      writable: true
    });
    expect(first.temporaryDirectory).toMatch(
      new RegExp(`^${fixture.temporaryRootDirectory.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}`)
    );
    expect(first.temporaryDirectory).not.toContain(conversation.id);
  });

  it('rechecks storage capacity before creation but keeps completed create requests idempotent', async () => {
    const assertCanCreate = vi.fn(async () => undefined);
    const fixture = await runtimeFixture({ assertCanCreate });
    const create = fixture.service.operations()['conversation.runtime.create']!;

    const first = await create(createRequest());
    assertCanCreate.mockRejectedValueOnce(new Error('CONVERSATION_HOSTING_STORAGE_FULL'));
    await expect(create(createRequest())).resolves.toEqual(first);
    expect(assertCanCreate).toHaveBeenCalledTimes(1);

    await expect(
      create({ ...createRequest(), clientRequestId: 'create-request-full' })
    ).rejects.toThrow('CONVERSATION_HOSTING_STORAGE_FULL');
    expect(fixture.runtime.createSession).toHaveBeenCalledTimes(1);
  });

  it('projects NONE and UNRESTRICTED across models and Host Web without activating legacy MCP snapshots', async () => {
    const cases = [
      {
        networkMode: 'NONE',
        hostedWebSearch: false,
        webAccess: false
      },
      {
        networkMode: 'UNRESTRICTED',
        hostedWebSearch: true,
        webAccess: true
      }
    ] as const;

    for (const expected of cases) {
      const fixture = await runtimeFixture({
        versionDraft: {
          ...draft,
          connectorIds: [],
          networkMode: expected.networkMode
        },
        mcpServers: [stdioMcpSnapshot, httpMcpSnapshot]
      });
      const conversation = await createConversation(fixture, [hostedWebModel]);
      expect(fixture.runtime.createSession.mock.calls[0]![0].models[0]!.hostedWebSearch).toBe(
        expected.hostedWebSearch
      );

      await fixture.service.operations()['conversation.runtime.message']!({
        conversationId: conversation.id,
        clientMessageId: `message-${expected.networkMode.toLowerCase()}`,
        prompt: 'Use the configured capabilities.',
        attachmentIds: [],
        __requestUserId: 7,
        __marAgentModel: hostedWebModel,
        __marAgentModels: [hostedWebModel]
      });

      const run = fixture.runtime.startRun.mock.calls[0]![0];
      expect(run.models[0]!.hostedWebSearch).toBe(expected.hostedWebSearch);
      expect(run.webAccess).toBe(expected.webAccess);
      expect(run).not.toHaveProperty('mcpServers');
      expect(fixture.processExecutorFactory).toHaveBeenLastCalledWith(
        expect.objectContaining({
          workspaceDirectory: expect.stringMatching(/\/content$/u),
          sourceWorkspacePath: expect.stringMatching(/^\/home\/template source\//u),
          filesDirectory: expect.stringMatching(/\/data\/files$/u),
          sandboxHomeDirectory: expect.stringMatching(/\/data\/sandbox-home$/u),
          scratchDirectory: expect.stringMatching(/\/scratch$/u),
          networkMode: expected.networkMode
        })
      );
      expect(fixture.processExecutorFactory.mock.calls.at(-1)![0]).not.toHaveProperty(
        'homeDirectory'
      );
      fixture.pendingRuns[0]!.complete({ status: 'SUCCEEDED', completedAt: 3_000 });
      await vi.waitFor(async () => {
        await expect(stat(run.temporaryDirectory)).resolves.toMatchObject({
          isDirectory: expect.any(Function)
        });
      });
    }
  });

  it('runs a legacy MCP snapshot without resolving its secret references or injecting MCP', async () => {
    const fixture = await runtimeFixture({
      versionDraft: { ...draft, connectorIds: [], networkMode: 'NONE' },
      mcpServers: [stdioMcpSnapshot]
    });
    const conversation = await createConversation(fixture);

    await fixture.service.operations()['conversation.runtime.message']!({
      conversationId: conversation.id,
      clientMessageId: 'message-no-legacy-mcp',
      prompt: 'Continue without the legacy tool.',
      attachmentIds: [],
      __requestUserId: 7,
      __marAgentModel: modelOne,
      __marAgentModels: [modelOne]
    });
    expect(fixture.runtime.startRun).toHaveBeenCalledOnce();
    expect(fixture.runtime.startRun.mock.calls[0]![0]).not.toHaveProperty('mcpServers');
    const snapshot = (await fixture.service.operations()['conversation.runtime.get']!({
      conversationId: conversation.id,
      __requestUserId: 7,
      __marAgentModels: [modelOne]
    })) as { conversation: ConversationSummary };
    expect(snapshot.conversation.activity).toMatchObject({ status: 'RUNNING', version: 1 });
  });

  it('advances last activity when a message is accepted and when its settlement completes', async () => {
    const fixture = await runtimeFixture();
    const conversation = await createConversation(fixture);
    fixture.setNow(5_000);

    await fixture.service.operations()['conversation.runtime.message']!({
      conversationId: conversation.id,
      clientMessageId: 'message-activity',
      prompt: 'Continue.',
      attachmentIds: [],
      __requestUserId: 7,
      __marAgentModel: modelOne,
      __marAgentModels: [modelOne]
    });
    expect(
      fixture.database.raw
        .prepare('SELECT last_activity_at FROM hosted_conversations WHERE id=?')
        .get(conversation.id)
    ).toEqual({ last_activity_at: 5_000 });

    fixture.pendingRuns[0]!.complete({ status: 'SUCCEEDED', completedAt: 6_000 });
    await vi.waitFor(() =>
      expect(
        fixture.database.raw
          .prepare('SELECT last_activity_at FROM hosted_conversations WHERE id=?')
          .get(conversation.id)
      ).toEqual({ last_activity_at: 6_000 })
    );
    fixture.setNow(1_000);
    await fixture.service.operations()['conversation.runtime.config.update']!({
      conversationId: conversation.id,
      modelId: 'model-1',
      __requestUserId: 7,
      __marAgentModel: modelOne,
      __marAgentModels: [modelOne]
    });
    expect(
      fixture.database.raw
        .prepare('SELECT updated_at,last_activity_at FROM hosted_conversations WHERE id=?')
        .get(conversation.id)
    ).toEqual({ updated_at: 6_000, last_activity_at: 6_000 });
  });

  it('does not expose a Node-owned conversation directory or metadata update operation', async () => {
    const fixture = await runtimeFixture();
    const operations = fixture.service.operations();

    expect(operations).not.toHaveProperty('conversation.runtime.list');
    expect(operations).not.toHaveProperty('conversation.runtime.metadata.update');
  });

  it('keeps a delayed configuration update from regressing activity advanced while it loads', async () => {
    const fixture = await runtimeFixture();
    const conversation = await createConversation(fixture);
    fixture.setNow(5_000);
    let reportVersionLoad!: () => void;
    let releaseVersionLoad!: () => void;
    const versionLoadStarted = new Promise<void>((resolve) => {
      reportVersionLoad = resolve;
    });
    const versionLoadReleased = new Promise<void>((resolve) => {
      releaseVersionLoad = resolve;
    });
    filesystemGate.wait = async () => {
      filesystemGate.wait = undefined;
      reportVersionLoad();
      await versionLoadReleased;
    };

    const configuration = fixture.service.operations()['conversation.runtime.config.update']!({
      conversationId: conversation.id,
      modelId: 'model-1',
      __requestUserId: 7,
      __marAgentModel: modelOne,
      __marAgentModels: [modelOne]
    });
    await versionLoadStarted;
    await fixture.store.advanceLastActivity(conversation.id, 6_000);
    releaseVersionLoad();

    const updated = (await configuration) as { conversation: ConversationSummary };
    expect(updated.conversation).toMatchObject({ lastActivityAt: 6_000 });
    expect(
      fixture.database.raw
        .prepare('SELECT updated_at,last_activity_at FROM hosted_conversations WHERE id=?')
        .get(conversation.id)
    ).toEqual({ updated_at: 6_000, last_activity_at: 6_000 });
  });

  it('queues first-message and automatic title candidates outside runtime metadata', async () => {
    const fixture = await runtimeFixture();
    const conversation = await createConversation(fixture);
    fixture.setNow(5_000);

    const first = (await fixture.service.operations()['conversation.runtime.message']!({
      conversationId: conversation.id,
      clientMessageId: 'message-title-first',
      prompt: '  New conversation  ',
      attachmentIds: [],
      __requestUserId: 7,
      __marAgentModel: modelOne,
      __marAgentModels: [modelOne]
    })) as { conversation: ConversationSummary };

    expect(first.conversation).not.toHaveProperty('title');
    expect(first.conversation).not.toHaveProperty('titleSource');
    expect(first.conversation).not.toHaveProperty('pinnedAt');
    expect(
      directoryChanges(fixture, conversation.id).map(({ version, kind }) => ({ version, kind }))
    ).toEqual([
      { version: 1, kind: 'created' },
      { version: 2, kind: 'activity' },
      { version: 3, kind: 'title' }
    ]);
    expect(directoryChanges(fixture, conversation.id)[2]).toMatchObject({
      title: 'New conversation',
      final: false
    });

    fixture.pendingRuns[0]!.complete({
      status: 'SUCCEEDED',
      completedAt: 6_000,
      title: '  Generated hosted title  '
    });
    await vi.waitFor(() =>
      expect(
        directoryChanges(fixture, conversation.id)
          .filter((change) => change.kind === 'title')
          .map(({ title, final }) => ({ title, final }))
      ).toEqual([
        { title: 'New conversation', final: false },
        { title: 'Generated hosted title', final: true }
      ])
    );

    const second = (await fixture.service.operations()['conversation.runtime.message']!({
      conversationId: conversation.id,
      clientMessageId: 'message-title-second',
      prompt: 'Second message must not reset the title.',
      attachmentIds: [],
      __requestUserId: 7,
      __marAgentModel: modelOne,
      __marAgentModels: [modelOne]
    })) as { conversation: ConversationSummary };
    expect(second.conversation).not.toHaveProperty('title');
    expect(
      directoryChanges(fixture, conversation.id).filter(({ kind }) => kind === 'title')
    ).toHaveLength(2);
    fixture.pendingRuns[1]!.complete({ status: 'SUCCEEDED', completedAt: 7_000 });
  });

  it('projects versioned directory activity and only notifies terminal unexpected outcomes', async () => {
    const fixture = await runtimeFixture();
    const conversation = await createConversation(fixture);
    const operations = fixture.service.operations();
    const activityPayloads = () =>
      fixture.workbenchEvents
        .map((event) => event.payload)
        .filter(
          (payload): payload is Record<string, unknown> =>
            typeof payload === 'object' &&
            payload !== null &&
            (payload as { kind?: unknown }).kind === 'activity'
        );
    const notifications = () =>
      fixture.workbenchEvents
        .map((event) => event.payload)
        .filter(
          (payload): payload is { event: { payload: Record<string, unknown> } } =>
            typeof payload === 'object' &&
            payload !== null &&
            (payload as { kind?: unknown }).kind === 'notification'
        );
    const send = (clientMessageId: string) =>
      operations['conversation.runtime.message']!({
        conversationId: conversation.id,
        clientMessageId,
        prompt: `Prompt ${clientMessageId}`,
        attachmentIds: [],
        __requestUserId: 7,
        __marAgentModel: modelOne,
        __marAgentModels: [modelOne]
      });
    const currentActivity = async () =>
      (
        (await operations['conversation.runtime.get']!({
          conversationId: conversation.id,
          __requestUserId: 7,
          __marAgentModels: [modelOne]
        })) as { conversation: ConversationSummary }
      ).conversation.activity;

    expect(await currentActivity()).toEqual({ status: 'IDLE', version: 0, updatedAt: 0 });

    await send('message-activity-success');
    expect(activityPayloads().map((payload) => payload.activity)).toEqual([
      { status: 'RUNNING', version: 1, updatedAt: 2_000 }
    ]);
    expect((await currentActivity()).status).toBe('RUNNING');
    fixture.service.replayActiveConversations();
    expect(activityPayloads()).toEqual([activityPayloads()[0], activityPayloads()[0]]);

    fixture.setNow(3_000);
    fixture.pendingRuns[0]!.complete({
      status: 'SUCCEEDED',
      completedAt: 3_000,
      title: 'Generated terminal title'
    });
    await vi.waitFor(() =>
      expect(activityPayloads().at(-1)?.activity).toEqual({
        status: 'IDLE',
        version: 2,
        updatedAt: 3_000
      })
    );
    fixture.service.replayActiveConversations();
    expect(activityPayloads()).toHaveLength(3);
    expect(notifications()).toHaveLength(1);
    expect(notifications()[0]?.event.payload).toMatchObject({
      targetType: 'CONVERSATION',
      userId: 7,
      templateId: 'template-1',
      conversationId: conversation.id,
      runId: 'run-1',
      notificationId: `run:node-1:${conversation.id}:run-1`,
      kind: 'RUN_TERMINAL',
      outcome: 'SUCCEEDED',
      occurredAt: 3_000
    });
    expect(notifications()[0]?.event.payload).not.toHaveProperty('conversationTitle');

    await send('message-activity-stop');
    expect(
      await operations['conversation.runtime.interrupt']!({
        conversationId: conversation.id,
        __requestUserId: 7
      })
    ).toEqual({ interrupted: true });
    expect(activityPayloads().at(-1)?.activity).toMatchObject({ status: 'CANCELLING' });
    fixture.pendingRuns[1]!.complete({ status: 'INTERRUPTED', completedAt: 4_000 });
    await vi.waitFor(() =>
      expect(activityPayloads().at(-1)?.activity).toMatchObject({ status: 'IDLE', version: 5 })
    );
    expect(notifications()).toHaveLength(1);

    await send('message-activity-unexpected');
    fixture.pendingRuns[2]!.complete({ status: 'INTERRUPTED', completedAt: 5_000 });
    await vi.waitFor(() => expect(notifications()).toHaveLength(2));
    expect(notifications()[1]?.event.payload).toMatchObject({
      outcome: 'INTERRUPTED',
      runId: 'run-3'
    });

    await send('message-activity-delete');
    const deletion = operations['conversation.runtime.delete']!({
      conversationId: conversation.id,
      __requestUserId: 7
    });
    await vi.waitFor(() => expect(fixture.pendingRuns[3]!.handle.cancel).toHaveBeenCalledOnce());
    fixture.pendingRuns[3]!.complete({ status: 'INTERRUPTED', completedAt: 6_000 });
    await deletion;
    expect(notifications()).toHaveLength(2);
  });

  it('omits a title candidate for an attachment-only send and queues the next non-empty message', async () => {
    const fixture = await runtimeFixture();
    const conversation = await createConversation(fixture);
    const operations = fixture.service.operations();
    const upload = (await operations['conversation.runtime.files.upload.create']!({
      conversationId: conversation.id,
      clientRequestId: 'upload-title-attachment-only',
      name: 'context.txt',
      size: 1,
      mimeType: 'text/plain',
      __requestUserId: 7
    })) as { upload: { uploadId: string } };
    await sendConversationUploadBody(
      fixture.service,
      {
        conversationId: conversation.id,
        uploadId: upload.upload.uploadId,
        __requestUserId: 7
      },
      Buffer.from('x')
    );
    const completed = (await operations['conversation.runtime.files.upload.complete']!({
      conversationId: conversation.id,
      uploadId: upload.upload.uploadId,
      __requestUserId: 7
    })) as { upload: { file: { id: string } } };

    const attachmentOnly = (await operations['conversation.runtime.message']!({
      conversationId: conversation.id,
      clientMessageId: 'message-title-attachment-only',
      prompt: '   ',
      attachmentIds: [completed.upload.file.id],
      __requestUserId: 7,
      __marAgentModel: modelOne,
      __marAgentModels: [modelOne]
    })) as { conversation: ConversationSummary };
    expect(attachmentOnly.conversation).not.toHaveProperty('title');
    expect(
      directoryChanges(fixture, conversation.id).filter(({ kind }) => kind === 'title')
    ).toEqual([]);
    fixture.pendingRuns[0]!.complete({ status: 'SUCCEEDED', completedAt: 6_000 });
    await vi.waitFor(() =>
      expect(
        fixture.database.raw
          .prepare(
            'SELECT status FROM hosted_conversation_messages WHERE conversation_id=? AND client_message_id=?'
          )
          .get(conversation.id, 'message-title-attachment-only')
      ).toEqual({ status: 'SUCCEEDED' })
    );

    const firstText = (await operations['conversation.runtime.message']!({
      conversationId: conversation.id,
      clientMessageId: 'message-title-first-text',
      prompt: '  First text after attachment  ',
      attachmentIds: [],
      __requestUserId: 7,
      __marAgentModel: modelOne,
      __marAgentModels: [modelOne]
    })) as { conversation: ConversationSummary };
    expect(firstText.conversation).not.toHaveProperty('title');
    expect(
      directoryChanges(fixture, conversation.id)
        .filter((change) => change.kind === 'title')
        .map(({ title, final }) => ({ title, final }))
    ).toEqual([{ title: 'First text after attachment', final: false }]);
    fixture.pendingRuns[1]!.complete({ status: 'SUCCEEDED', completedAt: 7_000 });
  });

  it('settles the Run and advances activity when automatic title persistence fails', async () => {
    const fixture = await runtimeFixture();
    const conversation = await createConversation(fixture);
    const titleCandidate = vi
      .spyOn(fixture.store, 'recordTitleCandidate')
      .mockRejectedValueOnce(new Error('TITLE_PERSIST_FAILED'));

    await fixture.service.operations()['conversation.runtime.message']!({
      conversationId: conversation.id,
      clientMessageId: 'message-title-failure',
      prompt: 'Temporary title.',
      attachmentIds: [],
      __requestUserId: 7,
      __marAgentModel: modelOne,
      __marAgentModels: [modelOne]
    });
    fixture.pendingRuns[0]!.complete({
      status: 'SUCCEEDED',
      completedAt: 6_000,
      title: 'Generated title'
    });

    await vi.waitFor(() =>
      expect(
        fixture.database.raw
          .prepare(
            `SELECT hosted_conversation_messages.status AS status,
                    hosted_conversations.last_activity_at AS last_activity_at
             FROM hosted_conversations
             JOIN hosted_conversation_messages
               ON hosted_conversation_messages.conversation_id=hosted_conversations.id
             WHERE hosted_conversations.id=?`
          )
          .get(conversation.id)
      ).toEqual({ status: 'SUCCEEDED', last_activity_at: 6_000 })
    );
    await vi.waitFor(() => expect(titleCandidate).toHaveBeenCalledTimes(2));
    expect(
      directoryChanges(fixture, conversation.id)
        .filter((change) => change.kind === 'title')
        .map(({ title, final }) => ({ title, final }))
    ).toEqual([
      { title: 'Temporary title.', final: false },
      { title: 'Generated title', final: true }
    ]);
  });

  it('keeps a late MAR Agent title as a directory candidate outside runtime metadata', async () => {
    const fixture = await runtimeFixture();
    const conversation = await createConversation(fixture);

    const accepted = (await fixture.service.operations()['conversation.runtime.message']!({
      conversationId: conversation.id,
      clientMessageId: 'message-title-custom',
      prompt: 'Temporary title.',
      attachmentIds: [],
      __requestUserId: 7,
      __marAgentModel: modelOne,
      __marAgentModels: [modelOne]
    })) as { conversation: ConversationSummary };
    expect(accepted.conversation).not.toHaveProperty('title');
    expect(accepted.conversation).not.toHaveProperty('pinnedAt');
    fixture.pendingRuns[0]!.complete({
      status: 'SUCCEEDED',
      completedAt: 6_000,
      title: 'Late generated title'
    });

    await vi.waitFor(() =>
      expect(
        fixture.database.raw
          .prepare(
            `SELECT hosted_conversation_messages.status AS status
             FROM hosted_conversations
             JOIN hosted_conversation_messages
               ON hosted_conversation_messages.conversation_id=hosted_conversations.id
             WHERE hosted_conversations.id=?`
          )
          .get(conversation.id)
      ).toEqual({ status: 'SUCCEEDED' })
    );
    await vi.waitFor(() =>
      expect(
        directoryChanges(fixture, conversation.id)
          .filter((change) => change.kind === 'title')
          .map(({ title, final }) => ({ title, final }))
      ).toEqual([
        { title: 'Temporary title.', final: false },
        { title: 'Late generated title', final: true }
      ])
    );
    expect(fixture.store.requireConversation(7, conversation.id)).not.toHaveProperty('title');
  });

  it('queues the first-message title only after Run acceptance while startup is delayed', async () => {
    const fixture = await runtimeFixture();
    const conversation = await createConversation(fixture);
    const pending = deferredRun('run-delayed-title');
    let reportRunStarting!: () => void;
    let releaseRunStart!: () => void;
    const runStarting = new Promise<void>((resolve) => {
      reportRunStarting = resolve;
    });
    const runStartReleased = new Promise<void>((resolve) => {
      releaseRunStart = resolve;
    });
    fixture.runtime.startRun.mockImplementationOnce(async () => {
      reportRunStarting();
      await runStartReleased;
      fixture.pendingRuns.push(pending);
      return pending.handle;
    });

    const message = fixture.service.operations()['conversation.runtime.message']!({
      conversationId: conversation.id,
      clientMessageId: 'message-title-start-race',
      prompt: 'Temporary first title.',
      attachmentIds: [],
      __requestUserId: 7,
      __marAgentModel: modelOne,
      __marAgentModels: [modelOne]
    });
    await runStarting;
    expect(
      directoryChanges(fixture, conversation.id).filter(({ kind }) => kind === 'title')
    ).toEqual([]);
    releaseRunStart();

    const accepted = (await message) as { conversation: ConversationSummary };
    expect(accepted.conversation).not.toHaveProperty('title');
    expect(
      directoryChanges(fixture, conversation.id)
        .filter((change) => change.kind === 'title')
        .map(({ title, final }) => ({ title, final }))
    ).toEqual([{ title: 'Temporary first title.', final: false }]);
    pending.complete({ status: 'SUCCEEDED', completedAt: 6_000, title: 'Generated title' });
    await vi.waitFor(() =>
      expect(
        directoryChanges(fixture, conversation.id)
          .filter((change) => change.kind === 'title')
          .map(({ title, final }) => ({ title, final }))
      ).toEqual([
        { title: 'Temporary first title.', final: false },
        { title: 'Generated title', final: true }
      ])
    );
  });

  it('deduplicates clientMessageId across repeated requests and restores history from the assigned HOME', async () => {
    const fixture = await runtimeFixture();
    const conversation = await createConversation(fixture);
    const message = fixture.service.operations()['conversation.runtime.message']!;
    const request = {
      conversationId: conversation.id,
      clientMessageId: 'message-idempotent',
      prompt: 'Continue.',
      attachmentIds: [],
      __requestUserId: 7,
      __marAgentModel: modelOne,
      __marAgentModels: [modelOne]
    };

    const first = await message(request);
    const repeated = await message(request);
    expect(repeated).toEqual(first);
    expect(fixture.runtime.startRun).toHaveBeenCalledTimes(1);

    fixture.runtime.history.mockResolvedValueOnce(
      conversationHistoryPage([
        {
          id: 'turn-1',
          sessionId: 'session-1',
          runId: 'run-1',
          userItemId: 'turn-1:user',
          status: 'SUCCEEDED',
          model: 'model-1',
          effort: null,
          access: 'full-access',
          items: [],
          startedAt: 1_000,
          completedAt: 1_100
        }
      ])
    );
    const snapshot = (await fixture.service.operations()['conversation.runtime.get']!({
      conversationId: conversation.id,
      __requestUserId: 7,
      __marAgentModels: [modelOne]
    })) as { turns: unknown[] };
    expect(snapshot.turns).toHaveLength(1);
    expect(fixture.runtime.history).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'session-1',
        homeDirectory: expect.stringMatching(/\/home$/u)
      })
    );
  });

  it('queues a second message without starting a concurrent Run during startup', async () => {
    const fixture = await runtimeFixture();
    const conversation = await createConversation(fixture);
    const pending = deferredRun('run-starting');
    let reportRunStarting!: () => void;
    let releaseRunStart!: () => void;
    const runStarting = new Promise<void>((resolve) => {
      reportRunStarting = resolve;
    });
    const runStartReleased = new Promise<void>((resolve) => {
      releaseRunStart = resolve;
    });
    fixture.runtime.startRun.mockImplementationOnce(async () => {
      reportRunStarting();
      await runStartReleased;
      fixture.pendingRuns.push(pending);
      return pending.handle;
    });
    const message = fixture.service.operations()['conversation.runtime.message']!;
    const first = message({
      conversationId: conversation.id,
      clientMessageId: 'message-starting-first',
      prompt: 'Start once.',
      attachmentIds: [],
      __requestUserId: 7,
      __marAgentModel: modelOne,
      __marAgentModels: [modelOne]
    });
    await runStarting;

    try {
      expect(fixture.service.prepareForDisable()).toBeUndefined();
      await expect(
        message({
          conversationId: conversation.id,
          clientMessageId: 'message-starting-second',
          prompt: 'Do not start concurrently.',
          attachmentIds: [],
          __requestUserId: 7,
          __marAgentModel: modelOne,
          __marAgentModels: [modelOne]
        })
      ).resolves.toMatchObject({ queueItemId: expect.any(String) });
      expect(fixture.runtime.startRun).toHaveBeenCalledOnce();
    } finally {
      releaseRunStart();
      await first;
      pending.complete({ status: 'SUCCEEDED', completedAt: 6_000 });
    }
    await vi.waitFor(() => expect(fixture.runtime.startRun).toHaveBeenCalledTimes(2));
    expect(fixture.runtime.startRun.mock.calls[1]![0]).toMatchObject({
      clientMessageId: 'message-starting-second',
      userPrompt: 'Do not start concurrently.'
    });
    fixture.pendingRuns[1]!.complete({ status: 'SUCCEEDED', completedAt: 7_000 });
  });

  it('projects running while startup is pending and clears it when startup fails', async () => {
    const fixture = await runtimeFixture();
    const conversation = await createConversation(fixture);
    const operations = fixture.service.operations();
    const entered = Promise.withResolvers<void>();
    const startup = Promise.withResolvers<never>();
    fixture.runtime.startRun.mockImplementationOnce(() => {
      entered.resolve();
      return startup.promise;
    });
    const message = operations['conversation.runtime.message']!({
      conversationId: conversation.id,
      clientMessageId: 'message-startup-failure',
      prompt: 'Start once.',
      attachmentIds: [],
      __requestUserId: 7,
      __marAgentModel: modelOne,
      __marAgentModels: [modelOne]
    });
    const outcome = expect(message).rejects.toThrow('TEST_STARTUP_FAILED');
    const activity = async () => {
      const snapshot = (await operations['conversation.runtime.get']!({
        conversationId: conversation.id,
        __requestUserId: 7,
        __marAgentModels: [modelOne]
      })) as { conversation: ConversationSummary };
      return snapshot.conversation.activity;
    };
    await entered.promise;
    try {
      expect(await activity()).toMatchObject({ status: 'RUNNING', version: 1 });
    } finally {
      startup.reject(new Error('TEST_STARTUP_FAILED'));
      await outcome;
    }
    expect(await activity()).toMatchObject({ status: 'IDLE', version: 2 });
  });

  it('waits for an admitted start, cancels its eventual handle and joins settlement during dispose', async () => {
    const fixture = await runtimeFixture();
    const conversation = await createConversation(fixture);
    const pending = deferredRun('run-dispose-starting');
    let entered!: () => void;
    let release!: () => void;
    const starting = new Promise<void>((resolve) => (entered = resolve));
    const gate = new Promise<void>((resolve) => (release = resolve));
    fixture.runtime.startRun.mockImplementationOnce(async () => {
      entered();
      await gate;
      return pending.handle;
    });
    const message = fixture.service.operations()['conversation.runtime.message']!({
      conversationId: conversation.id,
      clientMessageId: 'dispose-starting',
      prompt: 'Start.',
      attachmentIds: [],
      __requestUserId: 7,
      __marAgentModel: modelOne,
      __marAgentModels: [modelOne]
    });
    await starting;
    let disposed = false;
    const closing = fixture.service.dispose().then(() => (disposed = true));
    await Promise.resolve();
    expect(disposed).toBe(false);
    release();
    await message;
    await vi.waitFor(() => expect(pending.handle.cancel).toHaveBeenCalledOnce());
    expect(disposed).toBe(false);
    pending.complete({ status: 'INTERRUPTED', completedAt: 3_000 });
    await closing;
    expect(fixture.store.findMessage(7, conversation.id, 'dispose-starting')).toMatchObject({
      status: 'INTERRUPTED'
    });
  });

  it('continues cancellation and cleanup after a handle fails, then reports the first failure', async () => {
    const fixture = await runtimeFixture();
    const first = await createConversation(fixture);
    const second = (await fixture.service.operations()['conversation.runtime.create']!({
      ...createRequest(),
      clientRequestId: 'create-second-close-failure'
    })) as { conversation: ConversationSummary };
    const operations = fixture.service.operations();
    for (const [index, conversation] of [first, second.conversation].entries()) {
      await operations['conversation.runtime.message']!({
        conversationId: conversation.id,
        clientMessageId: `close-failure-${index}`,
        prompt: 'Run',
        attachmentIds: [],
        __requestUserId: 7,
        __marAgentModel: modelOne,
        __marAgentModels: [modelOne]
      });
    }
    const failure = new Error('FIRST_CANCEL_FAILED');
    fixture.pendingRuns[0]!.handle.cancel.mockImplementation(() => {
      throw failure;
    });
    const uploads = (
      fixture.service as unknown as { conversationUploads: { close(): Promise<void> } }
    ).conversationUploads;
    const closeUploads = vi
      .spyOn(uploads, 'close')
      .mockRejectedValue(new Error('UPLOAD_CLOSE_FAILED'));
    const closing = fixture.service.dispose();
    expect(fixture.pendingRuns[1]!.handle.cancel).toHaveBeenCalledOnce();
    fixture.pendingRuns[0]!.complete({ status: 'FAILED', completedAt: 3_000 });
    fixture.pendingRuns[1]!.complete({ status: 'INTERRUPTED', completedAt: 3_000 });
    await expect(closing).rejects.toBe(failure);
    expect(closeUploads).toHaveBeenCalledOnce();
    expect(fixture.store.findMessage(7, first.id, 'close-failure-0')?.status).toBe('FAILED');
    expect(fixture.store.findMessage(7, second.conversation.id, 'close-failure-1')?.status).toBe(
      'INTERRUPTED'
    );
    closeUploads.mockRestore();
  });

  it('cancels and waits for a started Run when message acceptance persistence fails', async () => {
    const fixture = await runtimeFixture();
    const conversation = await createConversation(fixture);
    await seedVersion(fixture, 'version-2', 2, draft);
    const pending = deferredRun('run-persistence-failed');
    fixture.runtime.startRun.mockImplementationOnce(async () => {
      fixture.pendingRuns.push(pending);
      return pending.handle;
    });
    vi.spyOn(fixture.store, 'saveMessageAcceptance').mockRejectedValueOnce(
      new Error('PERSISTENCE_FAILED')
    );
    let rejected = false;
    const operation = Promise.resolve(
      fixture.service.operations()['conversation.runtime.message']!({
        conversationId: conversation.id,
        clientMessageId: 'message-persistence-failed',
        prompt: 'Do not leave this execution running.',
        attachmentIds: [],
        __requestUserId: 7,
        __marAgentModel: modelOne,
        __marAgentModels: [modelOne]
      })
    ).then(
      () => undefined,
      (error: unknown) => {
        rejected = true;
        return error;
      }
    );

    await vi.waitFor(() => expect(pending.handle.cancel).toHaveBeenCalledOnce());
    await Promise.resolve();
    expect(rejected).toBe(false);

    pending.complete({ status: 'INTERRUPTED', completedAt: 6_000 });
    await expect(operation).resolves.toMatchObject({ message: 'PERSISTENCE_FAILED' });
    expect(
      fixture.store.findMessage(7, conversation.id, 'message-persistence-failed')
    ).toMatchObject({
      runId: 'run-persistence-failed',
      status: 'INTERRUPTED',
      updatedAt: 6_000
    });
    expect(
      fixture.database.raw
        .prepare('SELECT active_version_id FROM hosted_conversations WHERE id=?')
        .get(conversation.id)
    ).toEqual({ active_version_id: 'version-1' });
    expect(
      fixture.database.raw
        .prepare('SELECT id,reference_count FROM conversation_template_versions ORDER BY id')
        .all()
    ).toEqual([
      { id: 'version-1', reference_count: 1 },
      { id: 'version-2', reference_count: 0 }
    ]);
    const runInput = fixture.runtime.startRun.mock.calls[0]![0];
    await expect(lstat(runInput.temporaryDirectory)).resolves.toMatchObject({
      isDirectory: expect.any(Function)
    });
  });
});
