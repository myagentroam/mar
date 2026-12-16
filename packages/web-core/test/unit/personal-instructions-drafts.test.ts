import { afterEach, describe, expect, it, vi } from 'vitest';
import { showMessage } from '../../src/service/message-feedback-service.js';
import PersonalInstructionsSettings from '../../src/view/settings/PersonalInstructionsSettings.vue?unit-render';
import { MarMessageBox } from '../../src/service/message-box-service.js';
import { flushComponent, renderComponent, trigger } from './support/component-renderer.js';

vi.mock('../../src/service/message-feedback-service.js', () => ({ showMessage: vi.fn() }));

const initial = {
  common: 'Common saved',
  marAgent: 'MAR saved',
  codex: 'Codex saved',
  claudeCode: '',
  openCode: '',
  conversation: 'Saved chat preference'
};

const confirmed = 'confirm';

function gate<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((accept, fail) => {
    resolve = accept;
    reject = fail;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.mocked(showMessage).mockClear();
});

describe('Personal instruction draft ownership', () => {
  async function setup(validate?: () => Promise<boolean>) {
    vi.stubGlobal('Document', class {});
    vi.stubGlobal('ShadowRoot', class {});
    const feedback = (type: string) =>
      vi.mocked(showMessage).mock.calls.filter((call) => call[1] === type);
    const success = () => feedback('success');
    const error = () => feedback('error');
    const response = gate<{ instructions: typeof initial }>();
    const request = vi
      .fn()
      .mockResolvedValueOnce({ instructions: { ...initial } })
      .mockImplementation(() => response.promise);
    const view = renderComponent(
      PersonalInstructionsSettings,
      { request },
      {},
      validate === undefined ? {} : { validate }
    );
    await flushComponent();
    const input = () => view.findAll('MarInput').find((node) => node.props['type'] === 'textarea')!;
    const edit = (value: string) => trigger(input(), 'onUpdate:modelValue', value);
    const select = (index: number) => trigger(view.findAll('MarCheckTag')[index]!, 'onChange');
    const button = (variant: string) =>
      view
        .findAll('button')
        .find((node) => String(node.props['class']).includes(`mar-ui-button--${variant}`))!;
    const save = () => trigger(button('primary'), 'onClick');
    const clear = () => trigger(button('default'), 'onClick');
    const value = () => input().props['modelValue'];
    return { view, response, request, success, error, edit, select, save, clear, value };
  }

  it('saves the last conversation tab without changing the common draft', async () => {
    const { view, edit, select, save, value, response, request } = await setup();
    try {
      await edit('Unsubmitted work guidance');
      await select(5);
      expect(value()).toBe(initial.conversation);
      await edit('Explore alternatives');
      response.resolve({ instructions: { ...initial, conversation: 'Explore alternatives' } });
      await save();
      expect(request).toHaveBeenLastCalledWith('/api/personal-instructions/CONVERSATION', {
        method: 'PUT',
        body: JSON.stringify({ content: 'Explore alternatives' })
      });
      await select(0);
      expect(value()).toBe('Unsubmitted work guidance');
    } finally {
      view.unmount();
    }
  });

  it('merges only the submitted scope and retains active and inactive drafts after switching back', async () => {
    const fixture = await setup();
    const { view, edit, select, save, value, response, request } = fixture;
    try {
      await select(2);
      await edit('Codex unsaved');
      await select(0);
      await edit('Common submitted');
      const pending = save();
      await flushComponent();
      expect(request).toHaveBeenLastCalledWith('/api/personal-instructions/COMMON', {
        method: 'PUT',
        body: JSON.stringify({ content: 'Common submitted' })
      });
      await select(1);
      await edit('MAR unsaved');
      response.resolve({ instructions: { ...initial, common: 'Common authoritative' } });
      await pending;
      expect(value()).toBe('MAR unsaved');
      await select(2);
      expect(value()).toBe('Codex unsaved');
      await select(0);
      expect(value()).toBe('Common authoritative');
      await select(1);
      expect(value()).toBe('MAR unsaved');
      expect(fixture.success()).toHaveLength(1);
    } finally {
      view.unmount();
    }
  });

  it('keeps the submission scope and content while validation is pending', async () => {
    const validation = gate<boolean>();
    const { view, edit, select, save, request, response, value } = await setup(
      () => validation.promise
    );
    try {
      await edit('Validated common');
      const pending = save();
      await select(1);
      await edit('MAR during validation');
      validation.resolve(true);
      await flushComponent();
      expect(request).toHaveBeenLastCalledWith('/api/personal-instructions/COMMON', {
        method: 'PUT',
        body: JSON.stringify({ content: 'Validated common' })
      });
      response.resolve({ instructions: { ...initial, common: 'Validated common' } });
      await pending;
      expect(value()).toBe('MAR during validation');
    } finally {
      view.unmount();
    }
  });

  it('retains drafts on failure and allows a normal retry in the submitted scope', async () => {
    const fixture = await setup();
    const { view, edit, select, save, response, value, request } = fixture;
    try {
      await edit('Common retry draft');
      const pending = save();
      await flushComponent();
      await select(1);
      await edit('MAR failure draft');
      response.reject(new Error('Save unavailable'));
      await pending;
      expect(fixture.error()).toHaveLength(1);
      expect(fixture.success()).toHaveLength(0);
      expect(value()).toBe('MAR failure draft');
      await select(0);
      expect(value()).toBe('Common retry draft');
      request.mockResolvedValueOnce({ instructions: { ...initial, common: 'Common retry saved' } });
      await save();
      expect(value()).toBe('Common retry saved');
      await select(1);
      expect(value()).toBe('MAR failure draft');
    } finally {
      view.unmount();
    }
  });

  it('preserves newer edits when returning to the submitted scope before completion', async () => {
    const { view, edit, select, save, response, value } = await setup();
    try {
      await edit('Common submitted');
      const pending = save();
      await flushComponent();
      await select(1);
      await select(0);
      await edit('Common newer draft');
      await select(2);
      response.resolve({ instructions: { ...initial, common: 'Common submitted' } });
      await pending;
      await select(0);
      expect(value()).toBe('Common newer draft');
    } finally {
      view.unmount();
    }
  });

  it('does not write when form validation fails', async () => {
    const { view, edit, save, request, value } = await setup(async () => false);
    try {
      await edit('');
      await save();
      expect(request).toHaveBeenCalledTimes(1);
      expect(value()).toBe('');
    } finally {
      view.unmount();
    }
  });

  it('clears only the confirmed scope and retains other drafts while its response is pending', async () => {
    const confirmation = gate<Awaited<ReturnType<typeof MarMessageBox.confirm>>>();
    vi.spyOn(MarMessageBox, 'confirm').mockImplementation(async (_m, _t, options) => {
      await confirmation.promise;
      await options!.submit!(new AbortController().signal);
      return confirmed;
    });
    const { view, edit, select, response, request, value, clear } = await setup();
    try {
      await edit('Common clear draft');
      const pending = clear();
      await select(1);
      await edit('MAR clear draft');
      confirmation.resolve(confirmed);
      await flushComponent();
      expect(request).toHaveBeenLastCalledWith('/api/personal-instructions/COMMON', {
        signal: expect.any(AbortSignal),
        method: 'DELETE'
      });
      response.resolve({ instructions: { ...initial, common: '' } });
      await pending;
      expect(value()).toBe('MAR clear draft');
      await select(0);
      expect(value()).toBe('');
      await select(1);
      expect(value()).toBe('MAR clear draft');
    } finally {
      view.unmount();
    }
  });

  it('retains drafts on clear failure and does not write after canceling confirmation', async () => {
    const reported = vi.fn();
    const confirm = vi
      .spyOn(MarMessageBox, 'confirm')
      .mockImplementation(async (_m, _t, options) => {
        try {
          await options!.submit!(new AbortController().signal);
          return confirmed;
        } catch (cause) {
          reported(options!.submitError!(cause));
          throw 'cancel';
        }
      });
    const { view, edit, select, response, request, value, error, clear } = await setup();
    try {
      await edit('Common clear retry');
      const pending = clear();
      await flushComponent();
      await select(1);
      await edit('MAR retained');
      response.reject(new Error('Clear unavailable'));
      await pending;
      await flushComponent();
      expect(reported).toHaveBeenCalledOnce();
      expect(error()).toHaveLength(0);
      await select(0);
      expect(value()).toBe('Common clear retry');
      confirm.mockRejectedValueOnce('cancel');
      await clear();
      expect(request).toHaveBeenCalledTimes(2);
      expect(reported).toHaveBeenCalledOnce();
      expect(error()).toHaveLength(0);
      await select(1);
      expect(value()).toBe('MAR retained');
    } finally {
      view.unmount();
    }
  });
});
