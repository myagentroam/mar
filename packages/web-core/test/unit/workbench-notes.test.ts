import {
  emptyWorkbenchNotes,
  scratchpadId,
  workbenchNoteLimits,
  type WorkbenchNotes
} from '@myagentroam/protocol';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { createWorkbenchNotesService } from '../../src/service/workbench-notes-service.js';
import { ApiError } from '../../src/util/api-error.js';

function fixture() {
  let remote: WorkbenchNotes = structuredClone(emptyWorkbenchNotes);
  let offline = false;
  const request = vi.fn(async (_path: string, init?: RequestInit): Promise<WorkbenchNotes> => {
    if (offline) throw new Error('offline');
    if (init?.method === 'PUT') {
      const next = JSON.parse(String(init.body)) as WorkbenchNotes;
      if (next.revision !== remote.revision)
        throw new ApiError('WORKBENCH_NOTES_CONFLICT', 'Conflict');
      remote = { ...next, revision: next.revision + 1 };
    }
    return structuredClone(remote);
  });
  const send = async <T>(path: string, init?: RequestInit) => (await request(path, init)) as T;
  return {
    request,
    send,
    service: createWorkbenchNotesService(send),
    device: createWorkbenchNotesService(send),
    read: () => remote,
    goOffline: (value: boolean) => {
      offline = value;
    }
  };
}

afterEach(() => vi.useRealTimers());

describe('Workbench notes', () => {
  test('groups typing into a single acknowledged save and recovers an offline draft on refresh', async () => {
    vi.useFakeTimers();
    const { service, request, read, goOffline } = fixture();
    await service.refresh();
    service.edit(scratchpadId, 'first');
    service.edit(scratchpadId, 'first and second');
    expect(service.pending.value).toBe(true);
    expect(read().scratchpad).toBe('');
    expect(service.body(scratchpadId)).toBe('first and second');
    await vi.advanceTimersByTimeAsync(450);
    expect(read().scratchpad).toBe('first and second');
    expect(service.pending.value).toBe(false);
    expect(request.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(1);

    goOffline(true);
    service.edit(scratchpadId, 'offline edit');
    await service.flush();
    expect(service.draftError.value).toBeInstanceOf(Error);
    expect(service.body(scratchpadId)).toBe('offline edit');
    expect(read().scratchpad).toBe('first and second');
    goOffline(false);
    await service.refresh();
    expect(read().scratchpad).toBe('offline edit');
    expect(service.draftError.value).toBeUndefined();
  });

  test('rebases independent edits but preserves both versions of an edit to the same note', async () => {
    const { service, device, read } = fixture();
    await service.refresh();
    const note = (await service.create('original', 'Checklist'))!;
    await device.refresh();
    device.edit(note, 'other tab');
    await device.flush();
    service.edit(scratchpadId, 'first device');
    await service.flush();
    expect(read().scratchpad).toBe('first device');
    expect(read().notes[0]?.body).toBe('other tab');

    await device.refresh();
    device.edit(scratchpadId, 'second device');
    await device.flush();
    service.edit(scratchpadId, 'unsent draft');
    await service.flush();
    expect(read().scratchpad).toBe('second device');
    expect(service.body(scratchpadId)).toBe('unsent draft');
    expect(service.conflict(scratchpadId)).toEqual({ remote: 'second device' });
    const copy = await service.saveCopy(scratchpadId);
    expect(read().notes.find(({ id }) => id === copy)?.body).toBe('unsent draft');
    expect(service.body(scratchpadId)).toBe('second device');
  });

  test('restores an unconfirmed draft on reload without replacing a newer remote version', async () => {
    const { send, device, read } = fixture();
    let cached: string | null = null;
    const cache = {
      read: () => cached,
      write: (value: string | null) => {
        cached = value;
      }
    };
    vi.useFakeTimers();
    const beforeReload = createWorkbenchNotesService(send, cache);
    await beforeReload.refresh();
    beforeReload.edit(scratchpadId, 'not yet sent');

    await device.refresh();
    device.edit(scratchpadId, 'new server version');
    await device.flush();
    const afterReload = createWorkbenchNotesService(send, cache);
    await afterReload.refresh();
    expect(afterReload.body(scratchpadId)).toBe('not yet sent');
    expect(afterReload.conflict(scratchpadId)).toEqual({ remote: 'new server version' });
    expect(read().scratchpad).toBe('new server version');
    afterReload.discardDraft(scratchpadId);
    expect(cached).toBeNull();
    afterReload.edit(scratchpadId, 'another unsent draft');
    afterReload.dispose();
    expect(cached).toBeNull();
    beforeReload.dispose();
  });

  test('merges independent changes to the same cached note on refresh or revision rejection', async () => {
    const { service, device, read } = fixture();
    await service.refresh();
    service.edit(scratchpadId, 'Check build\nSend update');
    await service.flush();
    await device.refresh();
    service.edit(scratchpadId, 'Check test build\nSend update');
    device.edit(scratchpadId, 'Check build\nSend final update');
    await device.flush();
    await service.flush();
    expect(read().scratchpad).toBe('Check test build\nSend final update');
    expect(service.conflict(scratchpadId)).toBeUndefined();

    await device.refresh();
    service.edit(scratchpadId, 'Check test build\nSend the final update');
    device.edit(scratchpadId, 'Check signed build\nSend final update');
    await device.flush();
    await service.refresh();
    expect(read().scratchpad).toBe('Check signed build\nSend the final update');
    expect(service.conflict(scratchpadId)).toBeUndefined();
  });

  test('merges adjacent replacements to the same note without reporting a conflict', async () => {
    const { service, device, read } = fixture();
    await service.refresh();
    service.edit(scratchpadId, 'ABCD');
    await service.flush();
    await device.refresh();
    service.edit(scratchpadId, 'AXCD');
    device.edit(scratchpadId, 'ABYD');
    await device.flush();
    await service.flush();
    expect(read().scratchpad).toBe('AXYD');
    expect(service.conflict(scratchpadId)).toBeUndefined();
  });

  test('uses the visible version as the input baseline until composition commits', async () => {
    const { send, device, read } = fixture();
    const received = Promise.withResolvers<void>();
    let trackRead = false;
    const service = createWorkbenchNotesService(async <T>(path: string, init?: RequestInit) => {
      const response = await send<T>(path, init);
      if (trackRead && !init?.method) received.resolve();
      return response;
    });
    const base = 'First line\nSecond line';
    await service.refresh();
    service.edit(scratchpadId, base);
    await service.flush();
    await device.refresh();
    device.edit(scratchpadId, `${base}: done`);
    await device.flush();

    service.startComposition();
    trackRead = true;
    const refreshing = service.refresh();
    await received.promise;
    await Promise.resolve();
    expect(service.body(scratchpadId)).toBe(base);
    service.edit(scratchpadId, `待办：${base}`);
    service.endComposition();
    await refreshing;
    expect(read().scratchpad).toBe(`待办：${base}: done`);
    expect(service.conflict(scratchpadId)).toBeUndefined();
    service.dispose();
  });

  const longBody = 'x'.repeat(workbenchNoteLimits.body - 1);
  test.each([
    ['two edits insert text at the same position', 'Check:', 'Check: build', 'Check: logs'],
    ['an insertion touches the edge of a replacement', 'ABCD', 'AXCD', 'ABYCD'],
    ['a repeated section could be deleted from either position', 'TodoTodo', 'Todo', 'DoneTodo'],
    ['the merged result would exceed the body limit', longBody, `A${longBody}`, `${longBody}B`]
  ])('preserves both versions when %s', async (_case, base, local, remote) => {
    const { service, device, read } = fixture();
    await service.refresh();
    service.edit(scratchpadId, base);
    await service.flush();
    await device.refresh();
    service.edit(scratchpadId, local);
    device.edit(scratchpadId, remote);
    await device.flush();
    await service.flush();
    expect(service.body(scratchpadId)).toBe(local);
    expect(service.conflict(scratchpadId)).toEqual({ remote });
    expect(read().scratchpad).toBe(remote);
  });

  test('does not report a conflict when an unsent edit has been undone', async () => {
    const { service, device, read } = fixture();
    await service.refresh();
    service.edit(scratchpadId, 'temporary');
    service.edit(scratchpadId, '');
    await device.refresh();
    device.edit(scratchpadId, 'new server version');
    await device.flush();
    await service.refresh();
    expect(service.pending.value).toBe(false);
    expect(service.conflict(scratchpadId)).toBeUndefined();
    expect(service.body(scratchpadId)).toBe('new server version');
    expect(read().scratchpad).toBe('new server version');
  });

  test('preserves text typed while a save is in flight without showing a false conflict', async () => {
    const { request, read } = fixture();
    const started = Promise.withResolvers<void>();
    const acknowledge = Promise.withResolvers<void>();
    let hold = true;
    const service = createWorkbenchNotesService(async <T>(path: string, init?: RequestInit) => {
      if (hold && init?.method === 'PUT') {
        hold = false;
        started.resolve();
        await acknowledge.promise;
      }
      return (await request(path, init)) as T;
    });
    await service.refresh();
    service.edit(scratchpadId, 'first edit');
    const saving = service.flush();
    await started.promise;
    expect(service.saving.value).toBe(true);
    service.edit(scratchpadId, 'continued edit');
    acknowledge.resolve();
    await saving;
    expect(service.saving.value).toBe(false);
    expect(service.body(scratchpadId)).toBe('continued edit');
    expect(service.conflict(scratchpadId)).toBeUndefined();
    await service.flush();
    expect(read().scratchpad).toBe('continued edit');
  });

  test.each([false, true])(
    'saves a revert after reading back an unacknowledged write (reload: %s)',
    async (reload) => {
      const { send, read } = fixture();
      const committed = Promise.withResolvers<void>();
      const disconnect = Promise.withResolvers<void>();
      let cached: string | null = null;
      const cache = {
        read: () => cached,
        write: (value: string | null) => {
          cached = value;
        }
      };
      let loseResponse = true;
      const service = createWorkbenchNotesService(async <T>(path: string, init?: RequestInit) => {
        const response = await send<T>(path, init);
        if (loseResponse && init?.method === 'PUT') {
          loseResponse = false;
          committed.resolve();
          await disconnect.promise;
          throw new Error('disconnected');
        }
        return response;
      }, cache);
      await service.refresh();
      service.edit(scratchpadId, 'saved without acknowledgement');
      const saving = service.flush();
      await committed.promise;
      service.edit(scratchpadId, '');
      disconnect.resolve();
      await saving;
      expect(read().scratchpad).toBe('saved without acknowledgement');
      const resumed = reload ? createWorkbenchNotesService(send, cache) : service;
      if (reload) await resumed.refresh();
      else await resumed.flush();
      expect(read().scratchpad).toBe('');
      expect(resumed.body(scratchpadId)).toBe('');
      expect(resumed.conflict(scratchpadId)).toBeUndefined();
      expect(resumed.pending.value).toBe(false);
      expect(cached).toBeNull();
      resumed.dispose();
      service.dispose();
    }
  );

  test('does not report a reverted draft as a conflict when its only write was rejected', async () => {
    const { device, read, send } = fixture();
    const started = Promise.withResolvers<void>();
    const respond = Promise.withResolvers<void>();
    const service = createWorkbenchNotesService(async <T>(path: string, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        started.resolve();
        await respond.promise;
      }
      return send<T>(path, init);
    });
    await service.refresh();
    await device.refresh();
    device.edit(scratchpadId, 'new server version');
    await device.flush();

    service.edit(scratchpadId, 'edit in flight');
    const saving = service.flush();
    await started.promise;
    service.edit(scratchpadId, '');
    respond.resolve();
    await saving;

    expect(service.conflict(scratchpadId)).toBeUndefined();
    expect(service.pending.value).toBe(false);
    expect(service.body(scratchpadId)).toBe(read().scratchpad);
    service.dispose();
  });

  test('prevents an unacknowledged write from arriving after a revert was already read back', async () => {
    const { read, send } = fixture();
    let deliverLate: (() => Promise<unknown>) | undefined;
    const service = createWorkbenchNotesService(async <T>(path: string, init?: RequestInit) => {
      if (!deliverLate && init?.method === 'PUT') {
        deliverLate = () => send(path, init);
        throw new Error('connection dropped before acknowledgement');
      }
      return send<T>(path, init);
    });
    await service.refresh();
    service.edit(scratchpadId, 'in-flight edit');
    await service.flush();
    service.edit(scratchpadId, '');
    await service.flush();

    expect(service.pending.value).toBe(false);
    expect(read().scratchpad).toBe('');
    await expect(deliverLate!()).rejects.toMatchObject({ code: 'WORKBENCH_NOTES_CONFLICT' });
    expect(read().scratchpad).toBe('');
    service.dispose();
  });

  test('moves ordinary notes one place without crossing a boundary or changing their contents', async () => {
    const { service, device, read } = fixture();
    await service.refresh();
    const first = (await service.create('First'))!;
    const second = (await service.create('Second'))!;
    const third = (await service.create('Third'))!;
    const initial = read();
    expect(await service.move(first, -1)).toBeUndefined();
    expect(await service.move(third, 1)).toBeUndefined();
    expect(await service.move(scratchpadId, 1)).toBeUndefined();
    expect(read()).toEqual(initial);

    expect(await service.move(second, -1)).toBe(true);
    await device.refresh();
    expect(device.snapshot.value?.notes.map(({ id }) => id)).toEqual([second, first, third]);
    expect(await service.move(second, 1)).toBe(true);
    expect(read().notes).toEqual(initial.notes);
  });

  test('never recreates a remotely deleted note or treats Scratchpad as a movable note', async () => {
    const { service, device, read } = fixture();
    await service.refresh();
    const note = (await service.create('original', 'Checklist'))!;
    expect(await service.move(note, scratchpadId)).toBeUndefined();
    expect(await service.remove(scratchpadId)).toBeUndefined();
    expect(await service.rename(scratchpadId, 'different')).toBeUndefined();
    await device.refresh();
    expect(await device.remove(note)).toBe(scratchpadId);
    service.edit(note, 'draft before refresh');
    await service.flush();
    expect(read().notes).toEqual([]);
    expect(service.conflict(note)).toEqual({ remote: undefined });
    expect(service.orphaned.value.map(([id]) => id)).toEqual([note]);
    expect(service.body(note)).toBe('draft before refresh');
  });
});
