import { nextTick } from 'vue';
import { renderComponent, textContent } from './support/component-renderer.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import QuickPromptSettings from '../../src/view/settings/QuickPromptSettings.vue?unit-render';
import type { QuickPrompt } from '../../src/model/workbench.js';
import { i18n } from '../../src/service/locale-preference-service.js';

const apps: { unmount(): void }[] = [];
afterEach(() => {
  for (const app of apps.splice(0)) app.unmount();
  vi.clearAllMocks();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((accept, fail) => {
    resolve = accept;
    reject = fail;
  });
  return { promise, resolve, reject };
}

const first: QuickPrompt = { id: 'first/id', phrase: 'first', prompt: 'First body', updatedAt: 1 };
const second: QuickPrompt = { id: 'second', phrase: 'second', prompt: 'Second body', updatedAt: 2 };

function mount() {
  const request = vi.fn().mockResolvedValue({ prompt: first });
  const refresh = vi.fn().mockResolvedValue(undefined);
  const validate = vi.fn().mockResolvedValue(true);
  const view = renderComponent(
    QuickPromptSettings,
    { prompts: [first, second], loading: false, failed: false, request, refresh },
    {},
    { validate }
  );
  apps.push(view);
  const click = (key: string, index = 0) => {
    const label = i18n.global.t(key);
    const button = view.findAll('MarButton').filter((el) => textContent(el).trim() === label)[
      index
    ];
    if (!button) throw new Error('Missing prompt button: ' + label);
    if (typeof button.props.onClick !== 'function')
      throw new Error('Missing prompt action: ' + label);
    return button.props.onClick() as Promise<void> | void;
  };
  const field = (index: number) => view.findAll('MarInput')[index]!.props;
  return {
    request,
    refresh,
    validate,
    create: () => click('quickPrompts.add'),
    edit: (prompt: QuickPrompt) => click('quickPrompts.edit', prompt === first ? 0 : 1),
    save: () => Promise.resolve(click('common.save')).then(() => nextTick()),
    close: () => click('common.cancel'),
    fill: (index: number, value: string) =>
      (field(index)['onUpdate:modelValue'] as (v: string) => void)(value),
    visible: () => view.findAll('MarDialog').length === 1,
    busy: () => view.findAll('MarDialog')[0]?.props.doing ?? false,
    draft: () => ({ phrase: field(0).modelValue, prompt: field(1).modelValue })
  };
}

async function open(view: ReturnType<typeof mount>, prompt?: QuickPrompt) {
  await nextTick();
  if (prompt) view.edit(prompt);
  else view.create();
  await nextTick();
}

async function startSave(view: ReturnType<typeof mount>) {
  const saving = view.save();
  await new Promise<void>((resolve) => setImmediate(resolve));
  return { saving };
}

function expectSecond(view: ReturnType<typeof mount>, saving: boolean) {
  expect(view.visible()).toBe(true);

  expect(view.draft()).toEqual({ phrase: 'second', prompt: 'Second body' });
  expect(view.busy()).toBe(saving);
}

describe('Quick prompt editor save ownership', () => {
  it('creates and edits with validation, refreshes the list, and closes on success', async () => {
    const view = mount();
    await open(view);
    view.fill(0, 'created');
    view.fill(1, 'Created body');
    await view.save();
    expect(view.validate).toHaveBeenCalledOnce();
    expect(view.request).toHaveBeenLastCalledWith('/api/quick-prompts', {
      signal: expect.any(AbortSignal),
      method: 'POST',
      body: JSON.stringify({ phrase: 'created', prompt: 'Created body' })
    });
    expect(view.visible()).toBe(false);
    await open(view, first);
    view.fill(1, 'Edited body');
    await view.save();
    expect(view.request).toHaveBeenLastCalledWith('/api/quick-prompts/first%2Fid', {
      signal: expect.any(AbortSignal),
      method: 'PATCH',
      body: JSON.stringify({ phrase: 'first', prompt: 'Edited body' })
    });
    expect(view.refresh).toHaveBeenCalledTimes(3);
    expect(feedback.success).toHaveBeenCalledTimes(2);
    expect(view.visible()).toBe(false);
    expect(view.busy()).toBe(false);
  });

  it('preserves the current draft and identity on failure and permits retry', async () => {
    const view = mount();
    await open(view, first);
    view.fill(1, 'Retained draft');
    view.request.mockRejectedValueOnce(new Error('Save unavailable'));
    await view.save();
    expect(view.visible()).toBe(true);
    expect(view.draft().phrase).toBe(first.phrase);
    expect(view.draft().prompt).toBe('Retained draft');
    expect(view.busy()).toBe(false);
    expect(view.refresh).toHaveBeenCalledOnce();
    expect(feedback.error).toHaveBeenCalledOnce();
    await view.save();
    expect(view.visible()).toBe(false);
  });

  it('does not submit invalid forms or send a second request while saving', async () => {
    const view = mount();
    await open(view, first);
    view.validate.mockRejectedValueOnce(new Error('Invalid'));
    await view.save();
    expect(view.request).not.toHaveBeenCalled();
    const pending = deferred<{ prompt: QuickPrompt }>();
    view.request.mockReturnValueOnce(pending.promise);
    const { saving } = await startSave(view);
    await view.save();
    expect(view.request).toHaveBeenCalledOnce();
    pending.resolve({ prompt: first });
    await saving;
  });

  it.each(['success', 'failure'] as const)(
    'ignores a late %s and finally without clearing the new save busy state',
    async (outcome) => {
      const view = mount();
      const oldRequest = deferred<{ prompt: QuickPrompt }>();
      const newRequest = deferred<{ prompt: QuickPrompt }>();
      view.request.mockReturnValueOnce(oldRequest.promise).mockReturnValueOnce(newRequest.promise);
      await open(view, first);
      const old = await startSave(view);
      apps.pop()!.unmount();
      const next = mount();
      next.request.mockReturnValueOnce(newRequest.promise);
      await open(next, second);
      expectSecond(next, false);
      const current = await startSave(next);
      expect(next.request).toHaveBeenLastCalledWith('/api/quick-prompts/second', {
        signal: expect.any(AbortSignal),
        method: 'PATCH',
        body: JSON.stringify({ phrase: 'second', prompt: 'Second body' })
      });
      expectSecond(next, true);
      if (outcome === 'success') oldRequest.resolve({ prompt: first });
      else oldRequest.reject(new Error('Old save failed'));
      await old.saving;
      expectSecond(next, true);
      expect(view.refresh).toHaveBeenCalledOnce();
      expect(feedback.success).not.toHaveBeenCalled();
      expect(feedback.error).not.toHaveBeenCalled();
      newRequest.resolve({ prompt: second });
      await current.saving;
      expect(next.visible()).toBe(false);
      expect(feedback.success).toHaveBeenCalledOnce();
    }
  );

  it.each(['success', 'failure'] as const)(
    'ignores late refresh %s after another editor opens',
    async (outcome) => {
      const view = mount();
      const refresh = deferred<void>();
      view.refresh.mockReturnValueOnce(refresh.promise);
      await open(view, first);
      const old = await startSave(view);
      expect(view.refresh).toHaveBeenCalledTimes(2);
      expect(view.visible()).toBe(false);
      await nextTick();
      await open(view, second);
      if (outcome === 'success') refresh.resolve();
      else refresh.reject(new Error('Old refresh failed'));
      await old.saving;
      expectSecond(view, false);
      expect(feedback.success).toHaveBeenCalledOnce();
      expect(feedback.error).toHaveBeenCalledTimes(outcome === 'failure' ? 1 : 0);
      await view.save();
      expect(view.request).toHaveBeenLastCalledWith('/api/quick-prompts/second', expect.anything());
    }
  );

  it('locks before validation and discards validation after owner teardown', async () => {
    const view = mount();
    await open(view, first);
    const validation = deferred<boolean>();
    view.validate.mockReturnValueOnce(validation.promise);
    const old = await startSave(view);
    view.close();
    await view.save();
    view.edit(second);
    expect(view.validate).toHaveBeenCalledOnce();
    expect(view.visible()).toBe(true);
    expect(view.draft().phrase).toBe(first.phrase);
    apps.pop()!.unmount();
    validation.resolve(true);
    await old.saving;
    expect(view.request).not.toHaveBeenCalled();
  });

  it('releases a timed out editor without replaying a late validation', async () => {
    const view = mount();
    await open(view, first);
    const validation = deferred<boolean>();
    view.validate.mockReturnValueOnce(validation.promise);
    vi.useFakeTimers();
    try {
      const save = view.save();
      await vi.advanceTimersByTimeAsync(30000);
      await save;
      expect(view.busy()).toBe(false);
      expect(feedback.error).toHaveBeenCalledWith(i18n.global.t('common.submissionUnknown'));
      view.close();
      await open(view, second);
      validation.resolve(true);
      await nextTick();
      expect(view.request).not.toHaveBeenCalled();
      expectSecond(view, false);
    } finally {
      vi.useRealTimers();
    }
  });
});

const feedback = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  warning: vi.fn(),
  info: vi.fn()
}));
vi.mock('../../src/service/mar-message-presenter.js', () => ({
  presentMessage: (message: string, type: keyof typeof feedback) => feedback[type](message),
  dismissMessages: vi.fn()
}));
