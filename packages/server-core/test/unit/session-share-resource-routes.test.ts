import Fastify from 'fastify';
import type { FastifyRequest } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { serializeComposerTag } from '@myagentroam/protocol';
import { registerSessionShareResourceRoutes } from '../../src/session-share-resource-routes.js';
import type { SessionShares } from '../../src/session-shares.js';
import { databaseError } from '../../src/domain-errors.js';
import { NodeRequestError } from '../../src/node-request-error.js';

interface QueueItem {
  queueItemId: string;
  workspaceId: string;
  sessionId: string;
  content: string;
}

const apps: ReturnType<typeof Fastify>[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

async function fixture() {
  const app = Fastify();
  apps.push(app);
  let active = true;
  let fileBytes: Buffer = Buffer.from('resource');
  let queueItems: QueueItem[] = [];
  const executedContent: string[] = [];
  const runs: Record<string, { sessionId: string; workspaceId: string }> = {
    'run-current': { sessionId: 'session-current', workspaceId: 'workspace-fixed' },
    'run-other-session': { sessionId: 'session-other', workspaceId: 'workspace-fixed' },
    'run-other-workspace': { sessionId: 'session-current', workspaceId: 'workspace-other' }
  };
  const context = {
    nodeId: 'node-fixed',
    workspaceId: 'workspace-fixed',
    sessionId: 'session-current',
    user: { userId: 7, username: 'Owner', sessionHash: 'share-session', channel: true }
  };
  const resolved = { context, record: {} as never, sharerName: 'Owner' } as Awaited<
    ReturnType<SessionShares['resolve']>
  >;
  const resolve = vi.fn(async (_request: FastifyRequest<{ Params: { shareId: string } }>) => {
    if (!active) throw new Error('SESSION_SHARE_NOT_FOUND');
    return resolved;
  });
  const requestNode = vi.fn(async (...args: unknown[]): Promise<unknown> => {
    const operation = args[1];
    const data = args[2] as Record<string, unknown>;
    if (operation === 'workspace.queue.get' || operation === 'workspace.queue.reorder') {
      const items = queueItems.filter(
        (item) => item.sessionId === data.sessionId && item.workspaceId === data.workspaceId
      );
      if (operation === 'workspace.queue.reorder') {
        const ids = data.queueItemIds as string[];
        if (
          ids.length !== items.length ||
          ids.some((id) => !items.some((item) => item.queueItemId === id))
        )
          throw new NodeRequestError(
            { error: 'QUEUE_VERSION_CONFLICT', message: 'The queue order changed.' },
            'node-reorder',
            'node'
          );
      }
      return { queue: { version: 4, paused: false, items } };
    }
    if (operation === 'workspace.queue.message.update') {
      const item = queueItems.find((value) => value.queueItemId === data.queueItemId);
      if (item !== undefined) item.content = String(data.content);
    }
    if (operation === 'workspace.queue.message.execute') {
      const item = queueItems.find((value) => value.queueItemId === data.queueItemId);
      if (item !== undefined) executedContent.push(item.content);
    }
    if (operation === 'workspace.file.content.read') {
      const offset = data.offset as number;
      const limit = data.limit as number;
      return {
        file: {
          size: fileBytes.length,
          sourceRevision: 'a'.repeat(64),
          offset,
          bytes: fileBytes.subarray(offset, offset + limit)
        }
      };
    }
    if (operation === 'run.get') return { run: runs[String(data.runId)] };
    if (operation === 'run.image.read')
      return { image: { mime: 'image/png', dataBase64: Buffer.from('png').toString('base64') } };
    if (operation === 'node.skills.inspect')
      return { skills: [{ name: 'shared-skill' }, { name: 'node-only' }] };
    if (operation === 'workspace.skills.inspect')
      return { skills: [{ name: 'shared-skill' }, { name: 'workspace-only' }] };
    return { accepted: true };
  });

  app.register(
    async (scope) => {
      const requests = new WeakMap<FastifyRequest, typeof resolved>();
      scope.setErrorHandler((error, _request, reply) => databaseError(reply, error));
      scope.addHook('preHandler', async (request) => {
        requests.set(request, await resolve(request as Parameters<typeof resolve>[0]));
      });
      registerSessionShareResourceRoutes({
        app: scope,
        nodeControl: { requestNode } as never,
        access: (request) => requests.get(request)!,
        resolve
      });
    },
    { prefix: '/api/session-shares/:shareId' }
  );
  await app.ready();
  return {
    app,
    requestNode,
    resolve,
    context,
    setActive: (value: boolean) => {
      active = value;
    },
    setFileBytes: (value: Buffer) => {
      fileBytes = value;
    },
    setQueueItems: (value: QueueItem[]) => {
      queueItems = value;
    },
    executedContent
  };
}

describe('Session-share resource routes', () => {
  it('uses the fixed share target for file reads and exposes effective skills through the existing inspect operations', async () => {
    const f = await fixture();
    const file = await f.app.inject({
      url: '/api/session-shares/share-one/files/direct-metadata?path=notes.txt&nodeId=attacker&workspaceId=other&sessionId=other'
    });
    expect(file.statusCode).toBe(200);
    expect(f.requestNode).toHaveBeenCalledWith(
      'node-fixed',
      'workspace.file.direct.metadata',
      {
        path: 'notes.txt',
        workspaceId: 'workspace-fixed',
        sessionId: 'session-current'
      },
      {
        userId: 7,
        username: 'Owner',
        sessionHash: 'share-session',
        channel: true,
        workspaceId: 'workspace-fixed'
      }
    );

    const skills = await f.app.inject({ url: '/api/session-shares/share-one/effective-skills' });
    expect(skills.statusCode).toBe(200);
    expect(skills.json().skills).toEqual([
      { name: 'node-only', source: 'NODE_HOME' },
      { name: 'shared-skill', source: 'WORKSPACE' },
      { name: 'workspace-only', source: 'WORKSPACE' }
    ]);
    expect(f.requestNode).toHaveBeenCalledWith(
      'node-fixed',
      'node.skills.inspect',
      {
        workspaceId: 'workspace-fixed',
        sessionId: 'session-current'
      },
      expect.objectContaining({
        userId: 7,
        sessionHash: 'share-session',
        workspaceId: 'workspace-fixed'
      })
    );
    expect(f.requestNode).toHaveBeenCalledWith(
      'node-fixed',
      'workspace.skills.inspect',
      {
        workspaceId: 'workspace-fixed',
        sessionId: 'session-current',
        includeClaudeCompatibility: false
      },
      expect.objectContaining({
        userId: 7,
        sessionHash: 'share-session',
        workspaceId: 'workspace-fixed'
      })
    );
  });

  it('reads the normal queue for the fixed Session', async () => {
    const f = await fixture();
    f.setQueueItems([
      {
        queueItemId: 'own-item',
        workspaceId: 'workspace-fixed',
        sessionId: 'session-current',
        content: 'mine'
      },
      {
        queueItemId: 'other-item',
        workspaceId: 'workspace-fixed',
        sessionId: 'session-other',
        content: 'other session'
      },
      {
        queueItemId: 'other-workspace-item',
        workspaceId: 'workspace-other',
        sessionId: 'session-current',
        content: 'other workspace'
      }
    ]);
    const response = await f.app.inject({ url: '/api/session-shares/share-one/queue' });
    expect(response.statusCode).toBe(200);
    expect(f.requestNode).toHaveBeenCalledExactlyOnceWith(
      'node-fixed',
      'workspace.queue.get',
      { sessionId: 'session-current', workspaceId: 'workspace-fixed' },
      expect.objectContaining({ workspaceId: 'workspace-fixed' })
    );
    expect(response.json().queue.items).toEqual([
      {
        queueItemId: 'own-item',
        workspaceId: 'workspace-fixed',
        sessionId: 'session-current',
        content: 'mine'
      }
    ]);
  });

  it('rejects editing, deleting, or executing a queue item from another Session', async () => {
    const f = await fixture();
    f.setQueueItems([
      {
        queueItemId: 'other-item',
        workspaceId: 'workspace-fixed',
        sessionId: 'session-other',
        content: 'private'
      }
    ]);
    const attempts = [
      {
        method: 'PATCH',
        url: '/api/session-shares/share-one/queue/other-item',
        payload: { content: 'edited' }
      },
      { method: 'DELETE', url: '/api/session-shares/share-one/queue/other-item' },
      { method: 'POST', url: '/api/session-shares/share-one/queue/other-item/execute' }
    ] as const;
    for (const attempt of attempts) {
      const response = await f.app.inject(attempt);
      expect(response.statusCode).toBe(400);
      expect(response.json().error.code).toBe('QUEUE_ITEM_INVALID');
    }
    expect(f.requestNode.mock.calls.map((call) => call[1])).toEqual([
      'workspace.queue.get',
      'workspace.queue.get',
      'workspace.queue.get'
    ]);
  });

  it('refuses cross-Session queue reorder IDs and preserves Channel tags through edit and execute', async () => {
    const f = await fixture();
    const channelTag = serializeComposerTag('mar_channel', {
      source: 'WEB_SHARE',
      channelId: 'share-one',
      senderId: 'visitor-one',
      name: 'Guest'
    });
    const item: QueueItem = {
      queueItemId: 'own-item',
      workspaceId: 'workspace-fixed',
      sessionId: 'session-current',
      content: channelTag + '\nOriginal text'
    };
    f.setQueueItems([
      item,
      {
        queueItemId: 'other-item',
        workspaceId: 'workspace-fixed',
        sessionId: 'session-other',
        content: 'other'
      }
    ]);

    for (const queueItemIds of [['own-item', 'other-item'], ['other-item']]) {
      f.requestNode.mockClear();
      const conflict = await f.app.inject({
        method: 'PUT',
        url: '/api/session-shares/share-one/queue',
        payload: { expectedVersion: 4, queueItemIds }
      });
      expect(conflict.statusCode).toBe(409);
      expect(conflict.json().error).toMatchObject({
        code: 'QUEUE_VERSION_CONFLICT',
        message: 'The queue order changed.',
        upstreamRequestId: 'node-reorder'
      });
      expect(f.requestNode.mock.calls.map((call) => call[1])).toEqual(['workspace.queue.reorder']);
    }

    const reordered = await f.app.inject({
      method: 'PUT',
      url: '/api/session-shares/share-one/queue',
      payload: { expectedVersion: 4, queueItemIds: ['own-item'] }
    });
    expect(reordered.statusCode).toBe(200);
    expect(f.requestNode).toHaveBeenLastCalledWith(
      'node-fixed',
      'workspace.queue.reorder',
      {
        expectedVersion: 4,
        queueItemIds: ['own-item'],
        workspaceId: 'workspace-fixed',
        sessionId: 'session-current'
      },
      expect.objectContaining({
        userId: 7,
        sessionHash: 'share-session',
        workspaceId: 'workspace-fixed'
      })
    );

    const editedContent = channelTag + '\nEdited text';
    const edited = await f.app.inject({
      method: 'PATCH',
      url: '/api/session-shares/share-one/queue/own-item',
      payload: { content: editedContent }
    });
    expect(edited.statusCode).toBe(200);
    expect(f.requestNode).toHaveBeenLastCalledWith(
      'node-fixed',
      'workspace.queue.message.update',
      {
        queueItemId: 'own-item',
        content: editedContent,
        workspaceId: 'workspace-fixed',
        sessionId: 'session-current'
      },
      expect.objectContaining({
        userId: 7,
        sessionHash: 'share-session',
        workspaceId: 'workspace-fixed'
      })
    );
    const executed = await f.app.inject({
      method: 'POST',
      url: '/api/session-shares/share-one/queue/own-item/execute'
    });
    expect(executed.statusCode).toBe(200);
    expect(f.executedContent).toEqual([editedContent]);
  });

  it('retires attachment HTTP bodies and keeps cancellation in the authorized share scope', async () => {
    const f = await fixture();
    const base = '/api/session-shares/share-one/uploads';
    const uploadId = '00000000-0000-4000-8000-000000000011';
    for (const url of [
      base,
      `${base}/${uploadId}/chunks?offset=0`,
      `${base}/${uploadId}/complete`
    ]) {
      expect((await f.app.inject({ method: 'POST', url })).statusCode).toBe(404);
    }
    expect(f.requestNode).not.toHaveBeenCalled();
    const response = await f.app.inject({ method: 'POST', url: `${base}/${uploadId}/cancel` });
    expect(response.statusCode).toBe(200);
    expect(f.requestNode).toHaveBeenCalledExactlyOnceWith(
      'node-fixed',
      'workspace.files.upload.cancel',
      { uploadId, workspaceId: 'workspace-fixed', sessionId: 'session-current' },
      expect.objectContaining({
        userId: 7,
        sessionHash: 'share-session',
        workspaceId: 'workspace-fixed'
      })
    );
  });

  it('preserves file relay errors before starting a native shared preview', async () => {
    const f = await fixture();
    f.requestNode
      .mockResolvedValueOnce({
        file: { size: 4, offset: 0, sourceRevision: 'a'.repeat(64), bytes: Buffer.of(1) }
      })
      .mockRejectedValueOnce(new Error('FILE_RELAY_BUSY'));

    const response = await f.app.inject({
      url: '/api/session-shares/share-one/files/content?path=large.mp4'
    });

    expect(response.statusCode).toBe(429);
    expect(response.json()).toMatchObject({ error: { code: 'FILE_RELAY_BUSY' } });
    expect(response.headers['content-disposition']).toBeUndefined();
  });

  it('revalidates share admission for each chunk of a read-only Range response', async () => {
    const f = await fixture();
    const bytes = Buffer.alloc(512 * 1024 + 4, 0x61);
    f.setFileBytes(bytes);
    const response = await f.app.inject({
      url: '/api/session-shares/share-one/files/content?path=large.mp4',
      headers: { range: 'bytes=0-524288' }
    });
    expect(response.statusCode).toBe(206);
    expect(response.headers['content-range']).toBe('bytes 0-524288/524292');
    expect(response.rawPayload).toEqual(bytes.subarray(0, 524289));
    expect(f.resolve).toHaveBeenCalledTimes(4);
    expect(
      f.requestNode.mock.calls.filter((call) => call[1] === 'workspace.file.content.read')
    ).toHaveLength(3);
  });

  it('owns Run user-input, approval, interrupt, and image actions to the fixed Session', async () => {
    const f = await fixture();
    const userInput = await f.app.inject({
      method: 'POST',
      url: '/api/session-shares/share-one/runs/run-other-session/user-input/request-one',
      payload: { answers: { answer: 'no' } }
    });
    expect(userInput.statusCode).toBe(404);
    expect(userInput.json().error.code).toBe('RUN_NOT_FOUND');
    const interrupt = await f.app.inject({
      method: 'POST',
      url: '/api/session-shares/share-one/runs/run-other-workspace/interrupt'
    });
    expect(interrupt.statusCode).toBe(404);
    expect(interrupt.json().error.code).toBe('RUN_NOT_FOUND');
    const image = await f.app.inject({
      url: '/api/session-shares/share-one/runs/run-other-session/images/0'
    });
    expect(image.statusCode).toBe(404);
    expect(image.json().error.code).toBe('RUN_NOT_FOUND');
    const approval = await f.app.inject({
      method: 'POST',
      url: '/api/session-shares/share-one/runs/run-other-session/approvals/approval-one/decision',
      payload: { nodeId: 'attacker-node', decision: 'APPROVED' }
    });
    expect(approval.statusCode).toBe(404);
    expect(approval.json().error.code).toBe('RUN_NOT_FOUND');
    expect(f.requestNode.mock.calls.map((call) => call[1])).toEqual([
      'run.get',
      'run.get',
      'run.get',
      'run.get'
    ]);

    f.requestNode.mockClear();
    const ownInput = await f.app.inject({
      method: 'POST',
      url: '/api/session-shares/share-one/runs/run-current/user-input/request-one',
      payload: { answers: { answer: 'yes' } }
    });
    expect(ownInput.statusCode).toBe(200);
    expect(f.requestNode).toHaveBeenLastCalledWith(
      'node-fixed',
      'run.user-input.respond',
      {
        runId: 'run-current',
        requestId: 'request-one',
        answers: { answer: 'yes' },
        workspaceId: 'workspace-fixed',
        sessionId: 'session-current'
      },
      expect.objectContaining({
        userId: 7,
        sessionHash: 'share-session',
        workspaceId: 'workspace-fixed'
      })
    );

    const ownApproval = await f.app.inject({
      method: 'POST',
      url: '/api/session-shares/share-one/runs/run-current/approvals/approval-one/decision',
      payload: { nodeId: 'attacker-node', decision: 'REJECTED' }
    });
    expect(ownApproval.statusCode).toBe(200);
    expect(f.requestNode).toHaveBeenLastCalledWith(
      'node-fixed',
      'run.approval.decide',
      {
        runId: 'run-current',
        approvalId: 'approval-one',
        decision: 'REJECTED',
        workspaceId: 'workspace-fixed',
        sessionId: 'session-current'
      },
      expect.objectContaining({
        userId: 7,
        sessionHash: 'share-session',
        workspaceId: 'workspace-fixed'
      })
    );
    f.requestNode.mockClear();
    const invalidApproval = await f.app.inject({
      method: 'POST',
      url: '/api/session-shares/share-one/runs/run-current/approvals/approval-one/decision',
      payload: { decision: 'MAYBE' }
    });
    expect(invalidApproval.statusCode).toBe(400);
    expect(invalidApproval.json().error.code).toBe('APPROVAL_DECISION_INVALID');
    expect(f.requestNode).not.toHaveBeenCalled();

    const ownImage = await f.app.inject({
      url: '/api/session-shares/share-one/runs/run-current/images/0'
    });
    expect(ownImage.statusCode).toBe(200);
    expect(ownImage.rawPayload).toEqual(Buffer.from('png'));
    expect(f.requestNode).toHaveBeenLastCalledWith(
      'node-fixed',
      'run.image.read',
      { runId: 'run-current', imageIndex: 0 },
      { userId: 7, sessionHash: 'share-session', workspaceId: 'workspace-fixed' }
    );

    f.requestNode.mockClear();
    const wrongNative = await f.app.inject({
      url: '/api/session-shares/share-one/runs/native-history:session-other/images/reference'
    });
    expect(wrongNative.statusCode).toBe(400);
    expect(wrongNative.json().error.code).toBe('RUN_IMAGE_INVALID');
    expect(f.requestNode).not.toHaveBeenCalled();
    const native = await f.app.inject({
      url: '/api/session-shares/share-one/runs/native-history:session-current/images/file:reference'
    });
    expect(native.statusCode).toBe(200);
    expect(f.requestNode).toHaveBeenCalledWith(
      'node-fixed',
      'run.image.read',
      { runId: 'native-history:session-current', imageRef: 'file:reference' },
      { userId: 7, sessionHash: 'share-session', workspaceId: 'workspace-fixed' }
    );
  });

  it('relays validated image previews only while the Session share remains authorized', async () => {
    const f = await fixture();
    const runImage = await f.app.inject({
      url: '/api/session-shares/share-one/runs/run-current/images/0'
    });
    expect(runImage.statusCode).toBe(200);
    expect(runImage.headers['content-type']).toContain('image/png');
    expect(runImage.rawPayload).toEqual(Buffer.from('png'));
    expect(runImage.headers['x-mar-image-resized']).toBeUndefined();
    expect(f.requestNode).toHaveBeenLastCalledWith(
      'node-fixed',
      'run.image.read',
      { runId: 'run-current', imageIndex: 0 },
      { userId: 7, sessionHash: 'share-session', workspaceId: 'workspace-fixed' }
    );

    f.requestNode
      .mockResolvedValueOnce({
        run: { sessionId: 'session-current', workspaceId: 'workspace-fixed' }
      })
      .mockResolvedValueOnce({
        image: {
          mime: 'image/webp',
          dataBase64: Buffer.from('preview').toString('base64'),
          resized: true
        }
      });
    const runPreview = await f.app.inject({
      url: '/api/session-shares/share-one/runs/run-current/images/0?maxWidth=320&maxHeight=240'
    });
    expect(runPreview.statusCode).toBe(200);
    expect(runPreview.headers['x-mar-image-resized']).toBe('1');
    expect(f.requestNode).toHaveBeenLastCalledWith(
      'node-fixed',
      'run.image.read',
      { runId: 'run-current', imageIndex: 0, preview: { maxWidth: 320, maxHeight: 240 } },
      { userId: 7, sessionHash: 'share-session', workspaceId: 'workspace-fixed' }
    );

    f.requestNode.mockClear();
    f.requestNode.mockResolvedValueOnce({
      image: {
        mime: 'image/webp',
        dataBase64: Buffer.from('preview').toString('base64'),
        resized: false
      }
    });
    const fileImage = await f.app.inject({
      url: '/api/session-shares/share-one/files/content?path=images%2Fsource.png&maxWidth=320&maxHeight=240'
    });
    expect(fileImage.statusCode).toBe(200);
    expect(fileImage.headers['cache-control']).toBe('private, no-store');
    expect(fileImage.headers['x-mar-image-resized']).toBe('0');
    expect(f.requestNode).toHaveBeenLastCalledWith(
      'node-fixed',
      'workspace.file.content.read',
      {
        path: 'images/source.png',
        preview: { maxWidth: 320, maxHeight: 240 },
        workspaceId: 'workspace-fixed',
        sessionId: 'session-current'
      },
      {
        userId: 7,
        username: 'Owner',
        sessionHash: 'share-session',
        channel: true,
        workspaceId: 'workspace-fixed'
      }
    );

    f.requestNode.mockClear();
    for (const url of [
      '/api/session-shares/share-one/runs/run-current/images/0?maxWidth=320',
      '/api/session-shares/share-one/files/content?path=images%2Fsource.png&maxWidth=4097&maxHeight=240'
    ]) {
      const invalid = await f.app.inject({ url });
      expect(invalid.statusCode).toBe(400);
      expect(invalid.json().error.code).toBe('RUN_IMAGE_INVALID');
    }
    expect(f.requestNode).not.toHaveBeenCalled();

    f.setActive(false);
    const revoked = await f.app.inject({
      url: '/api/session-shares/share-one/runs/run-current/images/0?maxWidth=320&maxHeight=240'
    });
    expect(revoked.statusCode).toBe(404);
    expect(revoked.json().error.code).toBe('SESSION_SHARE_NOT_FOUND');
    expect(f.requestNode).not.toHaveBeenCalled();
  });

  it.each([
    {
      resource: 'files/content?path=images%2Fsource.gif&originalGif=1',
      operation: 'workspace.file.content.read'
    },
    {
      resource: 'runs/native-history%3Asession-current/images/file%3Asource.gif?originalGif=1',
      operation: 'run.image.read'
    }
  ])('keeps the GIF preview limit on shared $resource', async ({ resource, operation }) => {
    const f = await fixture();
    const url = `/api/session-shares/share-one/${resource}`;
    const bytes = Buffer.from('GIF89a');
    f.requestNode
      .mockResolvedValueOnce({
        image: { mime: 'image/gif', resized: false, dataBase64: bytes.toString('base64') }
      })
      .mockRejectedValueOnce(new Error('IMAGE_PREVIEW_TOO_LARGE'));
    const preview = await f.app.inject({ url });
    expect(preview.statusCode).toBe(200);
    expect(preview.headers['content-type']).toBe('image/gif');
    expect(preview.rawPayload).toEqual(bytes);
    const oversized = await f.app.inject({ url, headers: { range: 'bytes=0-5' } });
    expect(oversized.statusCode).toBe(413);
    expect(oversized.json().error.code).toBe('IMAGE_PREVIEW_TOO_LARGE');
    expect(f.requestNode).toHaveBeenCalledTimes(2);
    expect(f.requestNode).toHaveBeenLastCalledWith(
      'node-fixed',
      operation,
      expect.objectContaining({ preview: { originalGif: true } }),
      expect.objectContaining({ userId: 7, sessionHash: 'share-session' })
    );
  });

  it('rejects new file reads after share authorization is revoked', async () => {
    const f = await fixture();
    f.setActive(false);
    const response = await f.app.inject({
      url: '/api/session-shares/share-one/files/direct-metadata?path=notes.txt'
    });
    expect(response.statusCode).toBe(404);
    expect(response.json().error.code).toBe('SESSION_SHARE_NOT_FOUND');
    expect(f.requestNode).not.toHaveBeenCalled();
  });
});
