import { activeDirectory, homes } from './support/session-store-fixture.js';
import { createHash } from 'node:crypto';
import {
  appendFile,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { JsonlSessionStore } from '../../src/session/store/index.js';
import { openAgentSessionCatalog } from '../../src/sdk/session-catalog.js';

describe('JSONL session store', () => {
  it('rolls back the current session before a user turn and rebuilds retained state', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-agent-rollback-home-'));
    homes.push(home);
    const store = await JsonlSessionStore.open(home);
    const session = await store.createSession({ title: 'Original', workspace: home });
    const inputImages = join(await activeDirectory(home, session.id), 'resources');
    const generatedImages = join(home, '.mar', 'agent', 'sessions', session.id, 'generated_images');
    await mkdir(generatedImages);
    const inputContents = ['retained-input', 'removed-input'];
    const inputResources = await Promise.all(
      inputContents.map((content, index) =>
        store.persistInputImages(session.id, [
          {
            name: `input-${index + 1}.png`,
            mimeType: 'image/png',
            dataBase64: Buffer.from(content).toString('base64')
          }
        ])
      )
    );
    await writeFile(join(generatedImages, 'retained.png'), 'retained-generated');
    await writeFile(join(generatedImages, 'removed.png'), 'removed-generated');

    for (const [index, turnId] of ['turn-1', 'turn-2'].entries()) {
      const executionId = `execution-${index + 1}`;
      await store.append(session.id, {
        type: 'turn.user',
        payload: {
          prompt: `question-${index + 1}`,
          images: inputResources[index]
        },
        executionId,
        turnId
      });
      await store.append(session.id, {
        type: 'test.progress',
        payload: { turnId },
        executionId,
        turnId
      });
      if (index === 0) {
        await store.compact(session.id, {
          summary: 'Retained compact state',
          executionId,
          turnId
        });
        await store.updateTitle(session.id, 'Retained title', { executionId, turnId });
      }
      await store.append(session.id, {
        type: 'tool.completed',
        payload: {
          type: 'tool.completed',
          eventId: `image-${index + 1}`,
          sequence: index + 1,
          timestamp: `2026-09-09T00:00:0${index}.000Z`,
          sessionId: session.id,
          executionId,
          turnId,
          toolName: 'codex_image_gen',
          callId: `image-call-${index + 1}`,
          summary: index === 0 ? 'retained.png' : 'removed.png',
          artifacts: [
            {
              kind: 'image',
              name: index === 0 ? 'retained.png' : 'removed.png',
              mimeType: 'image/png',
              byteSize: 1,
              sha256: String(index + 1).repeat(64),
              fileName: index === 0 ? 'retained.png' : 'removed.png'
            }
          ]
        },
        executionId,
        turnId
      });
    }
    await store.close();

    const catalog = await openAgentSessionCatalog({ homeDirectory: home });
    const beforeRollback = Date.now();
    const rolledBack = await catalog.rollback(session.id, { boundaryTurnId: 'turn-1' });
    expect(rolledBack).toMatchObject({
      id: session.id,
      title: 'Retained title',
      workspace: home
    });
    expect(Date.parse(rolledBack.lastActivityAt)).toBeGreaterThanOrEqual(beforeRollback);
    await expect(catalog.history(session.id)).resolves.toMatchObject({
      entries: [
        expect.objectContaining({ kind: 'user', turnId: 'turn-1', text: 'question-1' }),
        expect.objectContaining({
          kind: 'event',
          event: expect.objectContaining({ turnId: 'turn-1', type: 'tool.completed' })
        })
      ]
    });
    expect(inputImages).toBe(join(await activeDirectory(home, session.id), 'resources'));
    expect(
      (await readdir(join(await activeDirectory(home, session.id), 'resources'))).sort()
    ).toEqual([
      `${inputResources[0]![0]!.resourceId}.bin`,
      `${inputResources[0]![0]!.resourceId}.json`
    ]);
    expect(await readdir(generatedImages)).toEqual(['retained.png']);

    const reopened = await JsonlSessionStore.open(home);
    await expect(reopened.readExecutionState(session.id)).resolves.toMatchObject({
      automaticTitlePending: false,
      contextRecords: [
        expect.objectContaining({
          type: 'compact.completed',
          turnId: 'turn-1',
          payload: expect.objectContaining({ summary: 'Retained compact state' })
        }),
        expect.objectContaining({ type: 'session.title.updated', turnId: 'turn-1' }),
        expect.objectContaining({ type: 'tool.completed', turnId: 'turn-1' })
      ]
    });
    const appended = await reopened.append(session.id, {
      type: 'turn.user',
      payload: { prompt: 'replacement' },
      executionId: 'execution-replacement',
      turnId: 'turn-replacement'
    });
    expect(appended.sequence).toBe(7);
    await reopened.close();

    await expect(
      catalog.rollback(session.id, { boundaryTurnId: 'missing-turn' })
    ).rejects.toMatchObject({ code: 'MAR_AGENT_ROLLBACK_TARGET_INVALID' });
    const writer = await JsonlSessionStore.open(home);
    const release = await writer.acquireSessionLease(session.id);
    await expect(catalog.rollback(session.id, { boundaryTurnId: 'turn-1' })).rejects.toMatchObject({
      code: 'MAR_AGENT_SESSION_LOCKED'
    });
    await release();
    await writer.close();
    await catalog.close();
  });
  it('rolls back the first user turn to the original empty session', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-agent-rollback-empty-home-'));
    homes.push(home);
    const store = await JsonlSessionStore.open(home);
    const session = await store.createSession({ workspace: home });
    await store.append(session.id, {
      type: 'turn.user',
      payload: { prompt: 'remove me' },
      executionId: 'execution',
      turnId: 'turn'
    });
    await store.close();

    const catalog = await openAgentSessionCatalog({ homeDirectory: home });
    await expect(catalog.rollback(session.id, { boundaryTurnId: null })).resolves.toMatchObject({
      id: session.id,
      title: 'New session'
    });
    await expect(catalog.history(session.id)).resolves.toEqual({ entries: [] });
    await catalog.close();

    const reopened = await JsonlSessionStore.open(home);
    await expect(reopened.readExecutionState(session.id)).resolves.toMatchObject({
      automaticTitlePending: true
    });
    expect(
      (
        await reopened.append(session.id, {
          type: 'turn.user',
          payload: { prompt: 'replacement' },
          executionId: 'replacement-execution',
          turnId: 'replacement-turn'
        })
      ).sequence
    ).toBe(2);
    await reopened.close();
  });
  it('rejects unsafe requests and reports missing files without revalidating trusted resources', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-current-resource-corrupt-'));
    homes.push(home);
    const store = await JsonlSessionStore.open(home);
    const session = await store.createSession({ workspace: home });
    const resource = await store.persistResource(session.id, {
      mimeType: 'image/png',
      dataBase64: Buffer.from('abc').toString('base64')
    });
    await store.append(session.id, {
      type: 'model.context',
      payload: {
        role: 'tool',
        callId: 'image',
        images: [resource]
      }
    });
    const directory = join(await activeDirectory(home, session.id), 'resources');
    const path = join(directory, `${resource.resourceId}.bin`);
    await expect(
      store.readInputImages(session.id, [
        { ...resource, name: 'unsafe.png', fileName: '../unsafe.bin' }
      ])
    ).rejects.toMatchObject({ code: 'MAR_AGENT_SESSION_CORRUPT' });
    await expect(store.readResource(session.id, '../unsafe')).resolves.toBeUndefined();
    await rm(path);
    await expect(store.readResource(session.id, resource.resourceId)).rejects.toMatchObject({
      code: 'MAR_AGENT_IMAGE_UNAVAILABLE'
    });
    await writeFile(path, 'xyz');
    await expect(store.readResource(session.id, resource.resourceId)).resolves.toMatchObject({
      dataBase64: Buffer.from('xyz').toString('base64')
    });
    if (process.platform !== 'win32') {
      await rm(path);
      await writeFile(join(directory, 'target.bin'), 'abc');
      await symlink('target.bin', path);
      await expect(store.readResource(session.id, resource.resourceId)).resolves.toMatchObject({
        dataBase64: Buffer.from('abc').toString('base64')
      });
    }
    await store.close();
  });
  it('ignores legacy image references without reading their private paths', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-agent-input-images-corrupt-home-'));
    homes.push(home);
    const store = await JsonlSessionStore.open(home);
    const session = await store.createSession({ title: 'Images', workspace: home });

    await expect(
      store.readInputImages(session.id, [
        { name: 'legacy.png', mimeType: 'image/png', byteSize: 3 }
      ])
    ).resolves.toEqual([]);
    await expect(
      store.readInputImages(session.id, [
        {
          name: 'unsafe.png',
          mimeType: 'image/png',
          byteSize: 3,
          fileName: '../unsafe.bin',
          sha256: 'a'.repeat(64)
        }
      ])
    ).resolves.toEqual([]);
    await expect(
      store.readInputImages(session.id, [
        {
          name: 'missing.png',
          mimeType: 'image/png',
          byteSize: 3,
          fileName: 'missing.bin',
          sha256: 'a'.repeat(64)
        }
      ])
    ).resolves.toEqual([]);
    const directory = join(home, '.mar', 'agent', 'sessions', session.id, 'input_images');
    await mkdir(directory);
    await writeFile(join(directory, 'target.bin'), 'abc');
    await expect(
      store.readInputImages(session.id, [
        {
          name: 'changed.png',
          mimeType: 'image/png',
          byteSize: 3,
          fileName: 'target.bin',
          sha256: 'b'.repeat(64)
        }
      ])
    ).resolves.toEqual([]);
    if (process.platform !== 'win32') {
      await symlink('target.bin', join(directory, 'linked.bin'));
      await expect(
        store.readInputImages(session.id, [
          {
            name: 'linked.png',
            mimeType: 'image/png',
            byteSize: 3,
            fileName: 'linked.bin',
            sha256: createHash('sha256').update('abc').digest('hex')
          }
        ])
      ).resolves.toEqual([]);
    }
    const mixedRecord = await store.append(session.id, {
      type: 'turn.user',
      payload: {
        prompt: 'mixed',
        images: [
          { name: 'legacy.png', mimeType: 'image/png', byteSize: 3 },
          {
            name: 'unsafe.png',
            mimeType: 'image/png',
            byteSize: 3,
            fileName: '../unsafe.bin',
            sha256: 'a'.repeat(64)
          }
        ]
      },
      executionId: 'execution',
      turnId: 'turn'
    });
    await expect(
      store.readInputImage(session.id, {
        sequence: mixedRecord.sequence,
        imageIndex: 0
      })
    ).resolves.toBeUndefined();
    await expect(
      store.readInputImage(session.id, {
        sequence: mixedRecord.sequence,
        imageIndex: 1
      })
    ).resolves.toBeUndefined();
    const catalog = await openAgentSessionCatalog({ homeDirectory: home });
    await expect(catalog.history(session.id)).resolves.toMatchObject({
      entries: [
        {
          kind: 'user',
          sequence: mixedRecord.sequence,
          images: [
            expect.objectContaining({ name: 'legacy.png', readable: false }),
            expect.objectContaining({ name: 'unsafe.png', readable: false })
          ]
        }
      ]
    });
    await catalog.close();
    await store.close();
  });
  it('keeps mixed legacy and readable images in original order without exposing pixels', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-agent-input-image-catalog-home-'));
    homes.push(home);
    const imageBase64 = Buffer.from('catalog-image').toString('base64');
    const store = await JsonlSessionStore.open(home);
    const session = await store.createSession({ title: 'Images', workspace: home });
    const images = await store.persistInputImages(session.id, [
      { name: 'diagram.png', mimeType: 'image/png', dataBase64: imageBase64 }
    ]);
    const record = await store.append(session.id, {
      type: 'turn.user',
      payload: {
        prompt: 'inspect',
        images: [{ name: 'legacy.png', mimeType: 'image/png', byteSize: 3 }, ...images]
      },
      executionId: 'execution',
      turnId: 'turn'
    });
    await store.close();

    const catalog = await openAgentSessionCatalog({ homeDirectory: home });
    const history = await catalog.history(session.id);
    expect(history.entries).toEqual([
      expect.objectContaining({
        kind: 'user',
        sequence: record.sequence,
        images: [
          {
            name: 'legacy.png',
            mimeType: 'image/png',
            byteSize: 3,
            readable: false
          },
          {
            name: 'diagram.png',
            mimeType: 'image/png',
            byteSize: 13,
            readable: true
          }
        ]
      })
    ]);
    expect(JSON.stringify(history)).not.toContain(imageBase64);
    await expect(
      catalog.readImage(session.id, { sequence: record.sequence, imageIndex: 0 })
    ).resolves.toBeUndefined();
    await expect(
      catalog.readImage(session.id, { sequence: record.sequence, imageIndex: 1 })
    ).resolves.toEqual({
      name: 'diagram.png',
      mimeType: 'image/png',
      byteSize: 13,
      dataBase64: imageBase64
    });
    await expect(
      catalog.readImage(session.id, { sequence: record.sequence, imageIndex: 2 })
    ).resolves.toBeUndefined();
    await catalog.close();
  });
  it('clears a session atomically while preserving its identity, title, and automatic-title setting', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-agent-clear-home-'));
    homes.push(home);
    const store = await JsonlSessionStore.open(home);
    const session = await store.createSession({ workspace: home });
    await store.updateTitle(session.id, 'Kept title');
    const inputImages = join(await activeDirectory(home, session.id), 'resources');
    const generatedImages = join(home, '.mar', 'agent', 'sessions', session.id, 'generated_images');
    await mkdir(generatedImages);
    const images = await store.persistInputImages(session.id, [
      {
        name: 'input.png',
        mimeType: 'image/png',
        dataBase64: Buffer.from('input').toString('base64')
      }
    ]);
    await writeFile(join(generatedImages, 'result.png'), 'result');
    await store.append(session.id, {
      type: 'turn.user',
      payload: {
        prompt: 'remove this history',
        images
      },
      executionId: 'execution',
      turnId: 'turn'
    });
    await store.append(session.id, {
      type: 'tool.completed',
      payload: {
        type: 'tool.completed',
        eventId: 'image',
        sequence: 1,
        timestamp: '2026-09-09T00:00:00.000Z',
        sessionId: session.id,
        executionId: 'execution',
        toolName: 'codex_image_gen',
        callId: 'image-call',
        summary: 'result.png',
        artifacts: [
          {
            kind: 'image',
            name: 'result.png',
            mimeType: 'image/png',
            byteSize: 6,
            sha256: 'a'.repeat(64),
            fileName: 'result.png'
          }
        ]
      },
      executionId: 'execution',
      turnId: 'turn'
    });
    await store.close();

    const catalog = await openAgentSessionCatalog({ homeDirectory: home });
    const cleared = await catalog.clear(session.id);
    expect(cleared).toMatchObject({
      id: session.id,
      title: 'Kept title',
      workspace: home
    });
    await expect(catalog.history(session.id)).resolves.toEqual({ entries: [] });
    expect(inputImages).toBe(join(await activeDirectory(home, session.id), 'resources'));
    await expect(readdir(inputImages)).resolves.toEqual([]);
    await expect(readdir(generatedImages)).resolves.toEqual([]);
    await catalog.close();

    const reopened = await JsonlSessionStore.open(home);
    await expect(reopened.readExecutionState(session.id)).resolves.toMatchObject({
      automaticTitlePending: false,
      contextRecords: [expect.objectContaining({ type: 'session.created' })]
    });
    expect(
      await reopened.append(session.id, {
        type: 'turn.user',
        payload: { prompt: 'new history' },
        executionId: 'next-execution',
        turnId: 'next-turn'
      })
    ).toMatchObject({ sequence: 2 });
    const release = await reopened.acquireSessionLease(session.id);
    const lockedCatalog = await openAgentSessionCatalog({ homeDirectory: home });
    await expect(lockedCatalog.clear(session.id)).rejects.toMatchObject({
      code: 'MAR_AGENT_SESSION_LOCKED'
    });
    await lockedCatalog.close();
    await release();
    await reopened.close();
  });
  it('fails a fork atomically when retained history references a missing generated image', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-agent-fork-missing-image-home-'));
    homes.push(home);
    const store = await JsonlSessionStore.open(home);
    const source = await store.createSession({ title: 'Original', workspace: home });
    await store.append(source.id, {
      type: 'tool.completed',
      payload: {
        type: 'tool.completed',
        eventId: 'missing-image',
        sequence: 1,
        timestamp: '2026-09-03T00:00:00.000Z',
        sessionId: source.id,
        executionId: 'execution',
        turnId: 'turn',
        toolName: 'codex_image_gen',
        callId: 'image-call',
        summary: 'missing.png',
        artifacts: [
          {
            kind: 'image',
            name: 'missing.png',
            mimeType: 'image/png',
            byteSize: 68,
            sha256: 'a'.repeat(64),
            fileName: 'missing.png'
          }
        ]
      },
      executionId: 'execution',
      turnId: 'turn'
    });

    await expect(
      store.forkSession(source.id, {
        boundaryTurnId: 'turn',
        title: 'Original (Copy 1)'
      })
    ).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(store.list()).resolves.toMatchObject({
      sessions: [expect.objectContaining({ id: source.id })]
    });
    const sessionDirectories = (
      await readdir(join(home, '.mar', 'agent', 'sessions'), {
        withFileTypes: true
      })
    )
      .filter((entry) => entry.isDirectory() && entry.name !== '.read-pins')
      .map((entry) => entry.name);
    expect(sessionDirectories).toEqual([source.id]);
    await store.close();
  });
  it('publishes a fork only after the retained history is fully copied', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-agent-fork-publish-home-'));
    homes.push(home);
    const store = await JsonlSessionStore.open(home);
    const source = await store.createSession({ title: 'Original', workspace: home });
    await store.append(source.id, {
      type: 'turn.user',
      payload: { prompt: 'question' },
      executionId: 'execution',
      turnId: 'turn'
    });

    let continueCopy!: () => void;
    const copyBlocked = new Promise<void>((resolve) => {
      continueCopy = resolve;
    });
    let markCopyStarted!: () => void;
    const copyStarted = new Promise<void>((resolve) => {
      markCopyStarted = resolve;
    });
    const probe = await open(join(home, 'probe'), 'w');
    const prototype = Object.getPrototypeOf(probe);
    await probe.close();
    const originalWriteFile = prototype.writeFile;
    const write = vi.spyOn(prototype, 'writeFile').mockImplementation(async function (
      this: object,
      ...args: unknown[]
    ) {
      if (typeof args[0] === 'string' && args[0].includes('"turn.user"')) {
        markCopyStarted();
        await copyBlocked;
      }
      return originalWriteFile.apply(this, args);
    });

    const forkPromise = store.forkSession(source.id, {
      boundaryTurnId: 'turn',
      title: 'Original (Copy 1)'
    });
    await copyStarted;
    const visibleDuringCopy = (await store.list()).sessions.some(
      (session) => session.title === 'Original (Copy 1)'
    );
    continueCopy();
    const forked = await forkPromise;
    write.mockRestore();

    expect(visibleDuringCopy).toBe(false);
    expect((await store.list()).sessions.map((session) => session.id)).toContain(forked.id);
    await store.close();
  });
  it('reads the latest persisted input token usage through the public SDK catalog', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-agent-usage-home-'));
    homes.push(home);
    const store = await JsonlSessionStore.open(home);
    const session = await store.createSession({ workspace: home });
    for (const [sequence, inputTokens, outputTokens] of [
      [1, 120, undefined],
      [2, undefined, 8],
      [3, 240, undefined],
      [4, undefined, 16],
      [5, 75_000, undefined]
    ] as const)
      await store.append(session.id, {
        type: 'usage.updated',
        payload: {
          type: 'usage.updated',
          eventId: `usage-${sequence}`,
          sequence,
          ...(sequence === 5 ? { purpose: 'compact' } : {}),
          timestamp: '2026-01-01T00:00:00.000Z',
          sessionId: session.id,
          executionId: 'execution',
          ...(inputTokens === undefined ? {} : { inputTokens }),
          ...(sequence === 3 ? { contextInputTokens: 340 } : {}),
          ...(outputTokens === undefined ? {} : { outputTokens })
        },
        executionId: 'execution',
        turnId: 'turn'
      });
    await store.close();

    const catalog = await openAgentSessionCatalog({ homeDirectory: home });
    await expect(catalog.contextUsage(session.id)).resolves.toEqual({
      inputTokens: 340,
      gcCount: 0,
      gcReclaimedTokens: 0
    });
    await catalog.close();

    const reopened = await JsonlSessionStore.open(home);
    await reopened.append(session.id, {
      type: 'context.compacted',
      payload: {
        type: 'context.compacted',
        compactionId: 'compact',
        eventId: 'compact',
        sequence: 5,
        timestamp: '2026-01-01T00:00:00.000Z',
        sessionId: session.id,
        executionId: 'execution',
        turnId: 'turn'
      },
      executionId: 'execution',
      turnId: 'turn'
    });
    await reopened.close();
    const compactedCatalog = await openAgentSessionCatalog({ homeDirectory: home });
    await expect(compactedCatalog.contextUsage(session.id)).resolves.toEqual({
      inputTokens: 0,
      gcCount: 0,
      gcReclaimedTokens: 0
    });
    await compactedCatalog.close();

    const retained = await JsonlSessionStore.open(home);
    await retained.append(session.id, {
      type: 'context.compacted',
      payload: {
        type: 'context.compacted',
        compactionId: 'compact-with-tail',
        eventId: 'compact-with-tail',
        sequence: 7,
        timestamp: '2026-01-01T00:00:00.000Z',
        sessionId: session.id,
        executionId: 'execution',
        retainedContext: true
      },
      executionId: 'execution',
      turnId: 'turn'
    });
    await retained.close();
    const retainedCatalog = await openAgentSessionCatalog({ homeDirectory: home });
    await expect(retainedCatalog.contextUsage(session.id)).resolves.toBeUndefined();
    await retainedCatalog.close();
  });
  it('does not scan unbounded history for stale context usage', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-agent-bounded-usage-home-'));
    homes.push(home);
    const store = await JsonlSessionStore.open(home);
    const session = await store.createSession({ workspace: home });
    await store.append(session.id, {
      type: 'usage.updated',
      payload: {
        type: 'usage.updated',
        eventId: 'stale-usage',
        sequence: 1,
        timestamp: '2026-01-01T00:00:00.000Z',
        sessionId: session.id,
        executionId: 'execution',
        inputTokens: 100
      },
      executionId: 'execution',
      turnId: 'turn'
    });
    for (let index = 0; index < 1000; index++)
      await store.append(session.id, {
        type: 'tool.result',
        payload: { index },
        executionId: 'execution',
        turnId: 'turn'
      });
    await store.close();

    const catalog = await openAgentSessionCatalog({ homeDirectory: home });
    await expect(catalog.contextUsage(session.id)).resolves.toBeUndefined();
    await catalog.close();
  });
  it('allows multiple SDK instances to share a HOME without an exclusive root lock', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-agent-shared-home-'));
    homes.push(home);
    const first = await JsonlSessionStore.open(home);
    const second = await JsonlSessionStore.open(home);
    const session = await first.createSession({ workspace: home });
    const release = await first.acquireSessionLease(session.id);
    await expect(second.acquireSessionLease(session.id)).rejects.toMatchObject({
      code: 'MAR_AGENT_SESSION_LOCKED'
    });
    await release();
    const releaseSecond = await second.acquireSessionLease(session.id);
    await releaseSecond();
    await first.close();
    await first.close();
    await expect(second.createSession({ workspace: home })).resolves.toMatchObject({
      workspace: home
    });
    await second.close();
  });
  it('ignores an incomplete final JSONL record but rejects middle corruption', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-agent-corrupt-home-'));
    homes.push(home);
    const store = await JsonlSessionStore.open(home);
    const session = await store.createSession({ workspace: home });
    const path = join(await activeDirectory(home, session.id), 'events-000001.jsonl');
    await appendFile(path, '{"partial":');
    await expect(store.read(session.id)).resolves.toHaveLength(1);
    const original = (await readFile(path, 'utf8')).split('\n')[0]!;
    await writeFile(path, `${original}\nnot-json\n${original}\n`);
    await expect(store.read(session.id)).rejects.toMatchObject({
      code: 'MAR_AGENT_SESSION_CORRUPT'
    });
    await store.close();
  });
  it('appends ordered records, pages sessions and persists compact boundaries', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-agent-home-'));
    homes.push(home);
    const store = await JsonlSessionStore.open(home);
    const session = await store.createSession({ title: 'Test', workspace: '/workspace' });
    await store.append(session.id, { type: 'turn.started', payload: { text: 'hello' } });
    await store.compact(session.id, { summary: 'summary' });
    expect((await store.read(session.id)).map((record) => record.sequence)).toEqual([1, 2, 3]);
    expect((await store.list()).sessions[0]).toMatchObject({ id: session.id, title: 'Test' });
    expect(await store.readPage(session.id, { limit: 2 })).toMatchObject({
      records: [expect.objectContaining({ sequence: 2 }), expect.objectContaining({ sequence: 3 })],
      previousBeforeSequence: 2
    });
    await store.close();
    const reopened = await JsonlSessionStore.open(home);
    expect((await reopened.readExecutionState(session.id)).contextRecords).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: 'compact.completed' })])
    );
    await reopened.close();
  });
  it('restores compacted execution state without reading older unrelated segments', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-agent-bounded-resume-home-'));
    homes.push(home);
    const store = await JsonlSessionStore.open(home);
    const session = await store.createSession({ workspace: home });
    const payload = 'x'.repeat(1024 * 1024);
    for (let index = 0; index < 17; index++)
      await store.append(session.id, { type: 'large.record', payload: { index, payload } });
    await store.compact(session.id, { summary: 'bounded summary' });
    await store.append(session.id, { type: 'turn.user', payload: { prompt: 'continue' } });
    await store.close();

    const directory = await activeDirectory(home, session.id);
    await writeFile(join(directory, 'events-000001.jsonl'), 'not-json\n');

    const reopened = await JsonlSessionStore.open(home);
    const release = await reopened.acquireSessionLease(session.id);
    await expect(reopened.readExecutionState(session.id)).resolves.toMatchObject({
      automaticTitlePending: false,
      contextRecords: [
        expect.objectContaining({ type: 'compact.completed' }),
        expect.objectContaining({ type: 'turn.user' })
      ]
    });
    await release();
    await reopened.close();
  });
  it('rebuilds missing resume indexes from a legacy Compact checkpoint', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-agent-resume-index-home-'));
    homes.push(home);
    const store = await JsonlSessionStore.open(home);
    const session = await store.createSession({ workspace: home });
    await store.append(session.id, {
      type: 'compact.completed',
      payload: { summary: 'legacy summary' }
    });
    await store.close();

    const indexPath = join(home, '.mar', 'agent', 'sessions', 'index.json');
    const disk = JSON.parse(await readFile(indexPath, 'utf8')) as {
      sessions: Array<{
        id: string;
        automaticTitlePending?: boolean;
        stateFormat?: 1;
        resume?: unknown;
      }>;
    };
    const indexed = disk.sessions.find((item) => item.id === session.id)!;
    delete indexed.automaticTitlePending;
    delete indexed.stateFormat;
    delete indexed.resume;
    await writeFile(indexPath, JSON.stringify(disk));

    const reopened = await JsonlSessionStore.open(home);
    const release = await reopened.acquireSessionLease(session.id);
    await expect(reopened.readExecutionState(session.id)).resolves.toMatchObject({
      automaticTitlePending: true,
      contextRecords: [expect.objectContaining({ type: 'compact.completed' })]
    });
    await release();
    await reopened.close();

    const rebuilt = JSON.parse(await readFile(indexPath, 'utf8')) as {
      sessions: Array<{
        id: string;
        automaticTitlePending?: boolean;
        resume?: {
          version?: number;
          compactSequence?: number;
        };
      }>;
    };
    expect(rebuilt.sessions.find((item) => item.id === session.id)).toMatchObject({
      automaticTitlePending: true,
      resume: {
        version: 1,
        compactSequence: 2
      }
    });
  });
  it('rejects a stale state locator without rebuilding old history on the request path', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-agent-stale-resume-index-home-'));
    homes.push(home);
    const store = await JsonlSessionStore.open(home);
    const session = await store.createSession({ title: 'Stale index', workspace: home });
    const firstCompact = await store.compact(session.id, { summary: 'first summary' });
    const latestCompact = await store.compact(session.id, { summary: 'latest summary' });
    await store.append(session.id, {
      type: 'compact.completed',
      payload: { summary: '   ' }
    });
    await store.close();

    const indexPath = join(home, '.mar', 'agent', 'sessions', 'index.json');
    const disk = JSON.parse(await readFile(indexPath, 'utf8')) as {
      sessions: Array<{
        id: string;
        resume?: {
          version: 1;
          compactSequence?: number;
        };
      }>;
    };
    const indexed = disk.sessions.find((item) => item.id === session.id)!;
    expect(indexed.resume?.compactSequence).toBe(latestCompact.sequence);
    indexed.resume = {
      ...indexed.resume!,
      compactSequence: firstCompact.sequence
    };
    await writeFile(indexPath, JSON.stringify(disk));

    const reopened = await JsonlSessionStore.open(home);
    const release = await reopened.acquireSessionLease(session.id);
    await expect(reopened.readExecutionState(session.id)).rejects.toMatchObject({
      code: 'MAR_AGENT_SESSION_CORRUPT'
    });
    await release();
    await reopened.close();
  });
  it('rolls large histories into bounded segments and pages from only the required tail', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-agent-segmented-home-'));
    homes.push(home);
    const store = await JsonlSessionStore.open(home);
    const session = await store.createSession({ workspace: home });
    const payload = 'x'.repeat(1024 * 1024);
    for (let index = 0; index < 17; index++)
      await store.append(session.id, { type: 'large.record', payload: { index, payload } });
    const directory = await activeDirectory(home, session.id);
    expect((await readdir(directory)).filter((name) => name.endsWith('.jsonl'))).toEqual([
      'events-000001.jsonl',
      'events-000002.jsonl'
    ]);
    expect(await store.readPage(session.id, { limit: 2 })).toMatchObject({
      records: [
        expect.objectContaining({ sequence: 17 }),
        expect.objectContaining({ sequence: 18 })
      ],
      previousBeforeSequence: 17
    });
    await store.close();
  });
  it('decodes only the JSONL tail needed by the requested history page', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-agent-windowed-page-home-'));
    homes.push(home);
    const store = await JsonlSessionStore.open(home);
    const session = await store.createSession({ workspace: home });
    await store.append(session.id, {
      type: 'large.old.record',
      payload: { text: 'x'.repeat(8 * 1024 * 1024) }
    });
    for (let index = 0; index < 100; index++)
      await store.append(session.id, { type: 'tail.record', payload: { index } });

    const path = join(await activeDirectory(home, session.id), 'events-000001.jsonl');
    const handle = await open(path, 'r+');
    try {
      await handle.write(Buffer.from('!'), 0, 1, 0);
    } finally {
      await handle.close();
    }

    await expect(store.read(session.id)).rejects.toMatchObject({
      code: 'MAR_AGENT_SESSION_CORRUPT'
    });
    await expect(store.readPage(session.id, { limit: 10 })).resolves.toMatchObject({
      records: Array.from({ length: 10 }, (_, offset) =>
        expect.objectContaining({ sequence: 93 + offset })
      ),
      previousBeforeSequence: 93
    });
    await store.close();
  });
  it('pages UTF-8 records across reverse-read chunk and cursor boundaries without gaps', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-agent-windowed-cursor-home-'));
    homes.push(home);
    const store = await JsonlSessionStore.open(home);
    const session = await store.createSession({ workspace: home });
    for (let index = 0; index < 130; index++)
      await store.append(session.id, {
        type: 'unicode.record',
        payload: {
          index,
          text: `${'界'.repeat((index % 17) * 257)}-${index}`
        }
      });
    const path = join(await activeDirectory(home, session.id), 'events-000001.jsonl');
    await appendFile(path, '{"incomplete":"tail');

    const newestToOldest: number[] = [];
    let beforeSequence: number | undefined;
    do {
      const page = await store.readPage(session.id, {
        limit: 7,
        ...(beforeSequence === undefined ? {} : { beforeSequence })
      });
      newestToOldest.unshift(...page.records.map((record) => record.sequence));
      beforeSequence = page.previousBeforeSequence;
    } while (beforeSequence !== undefined);
    expect(newestToOldest).toEqual(Array.from({ length: 131 }, (_, index) => index + 1));
    await store.close();
  });
  it('refreshes a concurrently replaced index and reconciles the JSONL tail under the lease', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-agent-cross-process-home-'));
    homes.push(home);
    const store = await JsonlSessionStore.open(home);
    const session = await store.createSession({ workspace: home });
    const indexPath = join(home, '.mar', 'agent', 'sessions', 'index.json');
    const disk = JSON.parse(await readFile(indexPath, 'utf8')) as {
      revision: number;
      sessions: Array<Record<string, unknown>>;
    };
    disk.revision += 10;
    const externalId = '11111111-1111-4111-8111-111111111111';
    disk.sessions.push({
      id: externalId,
      title: 'External',
      workspace: home,
      createdAt: '2026-01-01T00:00:00.000Z',
      lastActivityAt: '2026-01-01T00:00:00.000Z',
      nextSequence: 1,
      segments: [],
      storage: { encoding: 2, generation: '22222222-2222-4222-8222-222222222222' }
    });
    await writeFile(indexPath, JSON.stringify(disk));
    expect((await store.list({ limit: 10 })).sessions).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: externalId })])
    );

    const eventPath = join(await activeDirectory(home, session.id), 'events-000001.jsonl');
    const first = JSON.parse((await readFile(eventPath, 'utf8')).trim()) as Record<string, unknown>;
    await appendFile(
      eventPath,
      `${JSON.stringify({ ...first, recordId: 'external-record', sequence: 2 })}\n`
    );
    const release = await store.acquireSessionLease(session.id);
    const appended = await store.append(session.id, { type: 'after.external', payload: {} });
    expect(appended.sequence).toBe(3);
    await release();
    await appendFile(
      eventPath,
      `${JSON.stringify({ ...first, recordId: 'gapped-record', sequence: 5 })}\n`
    );
    await expect(store.acquireSessionLease(session.id)).rejects.toMatchObject({
      code: 'MAR_AGENT_SESSION_CORRUPT'
    });
    await store.close();
  });
});
