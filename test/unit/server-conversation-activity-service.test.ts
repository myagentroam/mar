import { describe, expect, it, vi } from 'vitest';
import { ConversationActivityService } from '../../packages/server-core/src/conversation-activity-service.js';
import { ConversationDirectoryService } from '../../packages/server-core/src/conversation-directory-service.js';

describe('Server hosted conversation activity service', () => {
  it('Delivers activity to the initiating user only when template authorization and owning Node match', async () => {
    const push = vi.fn();
    const templates = {
      assertCanUse: vi.fn(async () => ({ id: 'template-1', nodeId: 'node-1' }))
    };
    const service = new ConversationActivityService(templates as never, push);

    expect(
      await service.consume('node-1', {
        userId: 7,
        templateId: 'template-1',
        conversationId: 'conversation-1',
        activity: {
          status: 'RUNNING',
          version: 2,
          updatedAt: 3
        }
      })
    ).toBe(true);
    expect(templates.assertCanUse).toHaveBeenCalledWith(7, 'template-1');
    expect(push).toHaveBeenCalledWith(7, {
      type: 'conversation.activity',
      nodeId: 'node-1',
      conversationId: 'conversation-1',
      activity: {
        status: 'RUNNING',
        version: 2,
        updatedAt: 3
      }
    });
  });

  it('Rejects invalid projections, unauthorized templates, and mismatched owning Nodes', async () => {
    const push = vi.fn();
    const templates = {
      assertCanUse: vi
        .fn()
        .mockRejectedValueOnce(new Error('CONVERSATION_TEMPLATE_NOT_AUTHORIZED'))
        .mockResolvedValueOnce({ id: 'template-1', nodeId: 'node-2' })
    };
    const service = new ConversationActivityService(templates as never, push);
    const payload = {
      userId: 7,
      templateId: 'template-1',
      conversationId: 'conversation-1',
      activity: {
        status: 'RUNNING',
        version: 1,
        updatedAt: 2
      }
    };

    expect(await service.consume('node-1', { ...payload, userId: 0 })).toBe(false);
    expect(await service.consume('node-1', payload)).toBe(false);
    expect(await service.consume('node-1', payload)).toBe(false);
    expect(push).not.toHaveBeenCalled();
  });
});

it('serves the latest authorized activity before any Watch, including lookup and reconnect', async () => {
  const push = vi.fn();
  const check = vi.fn().mockResolvedValue({ nodeId: 'n' });
  const idle = vi.fn();
  const activity = new ConversationActivityService({ assertCanUse: check }, push, idle);
  const row = {
    node_id: 'n',
    conversation_id: 'c',
    template_id: 't',
    template_name: 'Template',
    title: 'Chat',
    title_source: 'DEFAULT',
    pinned_at: null,
    project_id: null,
    joined_project_id: null,
    created_at: 1,
    updated_at: 1,
    last_activity_at: 1,
    directory_version: 1
  };
  const pool = { execute: vi.fn(async () => [[row]]) };
  const directory = new ConversationDirectoryService(
    pool as never,
    async () => true,
    push,
    Date.now,
    undefined,
    activity
  );
  const actor = { userId: 7 };
  const send = (version: number, status: string) =>
    activity.consume('n', {
      ...actor,
      templateId: 't',
      conversationId: 'c',
      activity: { version, status, updatedAt: version }
    });
  const page = async (userId = 7) =>
    (await directory.list({ userId }, { scope: 'ungrouped', limit: 20 })).items[0]!.activity;
  await send(1, 'RUNNING');
  expect((await page()).status).toBe('RUNNING');
  expect((await page(8)).status).toBe('IDLE');
  expect(
    (await directory.list(actor, { scope: 'latest', limit: 1 })).items[0]?.activity.status
  ).toBe('RUNNING');
  await send(2, 'CANCELLING');
  expect((await directory.getLocation(actor, 'n', 'c')).conversation.activity.status).toBe(
    'CANCELLING'
  );
  await send(3, 'IDLE');
  await send(2, 'CANCELLING');
  expect(await page()).toMatchObject({ status: 'IDLE', version: 3 });
  const gate = Promise.withResolvers<{ nodeId: string }>();
  check.mockReturnValueOnce(gate.promise);
  const old = send(4, 'RUNNING');
  activity.disconnect('n');
  await send(1, 'RUNNING');
  gate.resolve({ nodeId: 'n' });
  await old;
  expect(await page()).toMatchObject({ status: 'RUNNING', version: 1 });
  check.mockRejectedValueOnce(new Error('CONVERSATION_TEMPLATE_NOT_AUTHORIZED'));
  expect(await send(2, 'IDLE')).toBe(false);
  expect(idle).toHaveBeenCalledExactlyOnceWith(actor.userId, 'n', 'c');
  expect((await page()).status).toBe('IDLE');
  const pending = Promise.withResolvers<{ nodeId: string }>();
  check.mockReturnValueOnce(pending.promise);
  const lateStart = send(3, 'RUNNING');
  check.mockRejectedValueOnce(new Error('CONVERSATION_TEMPLATE_NOT_AUTHORIZED'));
  expect(await send(4, 'IDLE')).toBe(false);
  pending.resolve({ nodeId: 'n' });
  await lateStart;
  expect((await page()).status).toBe('IDLE');
  await send(5, 'RUNNING');
  activity.disconnect('n');
  expect((await page()).status).toBe('IDLE');
});
