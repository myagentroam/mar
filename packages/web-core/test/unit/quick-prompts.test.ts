import { apiErrorFromResponse } from '../../src/util/api-error.js';
import { describe, expect, it, vi } from 'vitest';
import { createQuickPromptService } from '../../src/service/quick-prompt-service.js';

describe('Public Account Quick Tip Read', () => {
  it('keeps the confirmed prompts only while access is still valid', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({ prompts: [{ id: 'x', phrase: 'one', prompt: 'original' }] })
      .mockRejectedValueOnce(new Error('offline'))
      .mockRejectedValueOnce(apiErrorFromResponse({}, 403));
    const service = createQuickPromptService({ request });
    await service.refresh();
    await service.refresh();
    expect(service.prompts.value).toHaveLength(1);
    await service.refresh();
    expect(service.prompts.value).toHaveLength(0);
    expect(service.failed.value).toBe(true);
  });
  it('does not republish a pre-denial write after access returns', async () => {
    const pending = Promise.withResolvers<unknown>();
    const prompt = { id: 'one', phrase: 'review', prompt: 'current', updatedAt: 2 };
    const request = vi
      .fn()
      .mockReturnValueOnce(pending.promise)
      .mockRejectedValueOnce(apiErrorFromResponse({}, 403))
      .mockResolvedValueOnce({ prompts: [] })
      .mockResolvedValueOnce({ prompt });
    const service = createQuickPromptService({ request });
    const old = service.writes.save(prompt.id, { phrase: 'review', prompt: 'old' });
    await service.refresh();
    await service.refresh();
    pending.resolve({ prompt: { ...prompt, prompt: 'old' } });
    await old;
    expect(service.prompts.value).toEqual([]);
    expect(service.writes.pending.size).toBe(0);
    await service.writes.save(prompt.id, prompt);
    expect(service.prompts.value).toEqual([prompt]);
  });
  it.each(['success', 'failure'] as const)(
    'discards old-account %s without settling a new-account refresh',
    async (outcome) => {
      let resolveOld!: (value: unknown) => void;
      let rejectOld!: (error: Error) => void;
      let resolveCurrent!: (value: unknown) => void;
      const request = vi
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise((resolve, reject) => {
              resolveOld = resolve;
              rejectOld = reject;
            })
        )
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveCurrent = resolve;
            })
        );
      const service = createQuickPromptService({ request });
      const old = service.refresh();
      service.dispose();
      const nextService = createQuickPromptService({ request });
      const current = nextService.refresh();
      if (outcome === 'success') resolveOld({ prompts: [{ id: 'private-old-prompt' }] });
      else rejectOld(new Error('old request failed'));
      await old;
      expect(service.prompts.value).toEqual([]);
      expect(nextService.loading.value).toBe(true);
      expect(service.failed.value).toBe(false);
      resolveCurrent({ prompts: [] });
      await current;
      expect(nextService.loading.value).toBe(false);
    }
  );

  it('publishes deletion despite owner teardown and ignores stale reads and prior accounts', async () => {
    const stale = Promise.withResolvers<unknown>();
    const latest = Promise.withResolvers<unknown>();
    const removed = Promise.withResolvers<unknown>();
    const row = { id: 'a', phrase: 'review', prompt: 'old', updatedAt: 1 };
    const request = vi
      .fn()
      .mockResolvedValueOnce({ prompts: [row] })
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValueOnce({})
      .mockReturnValueOnce(latest.promise)
      .mockReturnValueOnce(removed.promise)
      .mockResolvedValueOnce({ prompts: [row] });
    const service = createQuickPromptService({ request });
    await service.refresh();
    const prior = service.refresh();
    await service.writes.remove('a');
    stale.resolve({ prompts: [row] });
    await prior;
    expect(service.prompts.value).toEqual([]);
    latest.resolve({ prompts: [] });
    await service.refresh();
    const old = service.writes.remove('a');
    service.dispose();
    const nextService = createQuickPromptService({ request });
    await nextService.refresh();
    removed.resolve({});
    await old;
    expect(service.prompts.value).toEqual([]);
    expect(nextService.prompts.value).toEqual([row]);
  });

  it('publishes a committed write before reopening and rejects an older snapshot', async () => {
    const stale = Promise.withResolvers<unknown>();
    const write = Promise.withResolvers<unknown>();
    const latest = Promise.withResolvers<unknown>();
    const request = vi
      .fn()
      .mockReturnValueOnce(stale.promise)
      .mockReturnValueOnce(write.promise)
      .mockReturnValueOnce(latest.promise);
    const service = createQuickPromptService({ request });
    const read = service.refresh();
    const record = { id: 'a', phrase: 'review', prompt: 'New body', updatedAt: 2 };
    const saving = service.writes.save(record.id, { phrase: record.phrase, prompt: record.prompt });
    expect(service.writes.pending.has('a')).toBe(true);
    write.resolve({ prompt: record });
    await saving;
    expect(service.writes.pending.has('a')).toBe(false);
    stale.resolve({ prompts: [{ ...record, prompt: 'Stale' }] });
    await read;
    expect(service.prompts.value).toEqual([record]);
    latest.resolve({ prompts: [record] });
    await service.refresh();
    expect(service.prompts.value).toEqual([record]);
    expect(service.loading.value).toBe(false);
  });

  it('does not publish an earlier account write or unlock a newer edit after document disposal', async () => {
    const old = Promise.withResolvers<unknown>();
    const current = Promise.withResolvers<unknown>();
    const request = vi.fn().mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
    const service = createQuickPromptService({ request });
    const draft = { phrase: 'review', prompt: 'first' };
    const saving = service.writes.save('id', draft);
    service.dispose();
    const nextService = createQuickPromptService({ request });
    const next = nextService.writes.save('id', { ...draft, prompt: 'second' });
    old.resolve({ prompt: { id: 'id', ...draft, updatedAt: 1 } });
    await saving;
    expect(service.prompts.value).toEqual([]);
    expect(nextService.writes.pending.has('id')).toBe(true);
    current.resolve({ prompt: { id: 'id', phrase: 'review', prompt: 'second', updatedAt: 2 } });
    await next;
    expect(nextService.prompts.value[0]?.prompt).toBe('second');
  });

  it('Coalesce concurrent refreshes, keep the old list after failure, and allow a later retry', async () => {
    let reject!: (error: Error) => void;
    const request = vi.fn().mockImplementationOnce(
      () =>
        new Promise((_resolve, fail) => {
          reject = fail;
        })
    );
    const service = createQuickPromptService({ request });
    const { loading, failed } = service;
    const first = service.refresh();
    const second = service.refresh();
    expect(request).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledWith('/api/quick-prompts');
    expect(loading.value).toBe(true);
    reject(new Error('offline'));
    await Promise.all([first, second]);
    expect(failed.value).toBe(true);
    expect(loading.value).toBe(false);
    request.mockResolvedValue({ prompts: [] });
    await service.refresh();
    expect(failed.value).toBe(false);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('Do not replace the current list with a non-array response', async () => {
    const service = createQuickPromptService({
      request: vi.fn().mockResolvedValue({ prompts: null })
    });
    await service.refresh();
    expect(service.prompts.value).toEqual([]);
  });
});
