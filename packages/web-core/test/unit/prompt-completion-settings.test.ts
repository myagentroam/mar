import { expect, it, vi } from 'vitest';
import { reactive } from 'vue';
import PromptCompletionSettings from '../../src/view/settings/PromptCompletionSettings.vue?unit-render';
import { flushComponent, renderComponent, trigger } from './support/component-renderer.js';

// @test-covers packages/web-core/src/view/settings/PromptCompletionSettings.vue
it('orders prompt completion reasoning options without using display order as the model fallback', async () => {
  const request = async <T>(path: string): Promise<T> =>
    (path.endsWith('/models')
      ? {
          models: [
            { id: 'current', name: 'Current model', enabled: true, reasoningEfforts: ['high'] },
            {
              id: 'other',
              name: 'Other model',
              enabled: true,
              reasoningEfforts: ['ultra', 'low', 'max']
            }
          ]
        }
      : { configuration: { enabled: true, modelId: 'current', reasoningEffort: 'high' } }) as T;
  const view = renderComponent(PromptCompletionSettings, { request, writable: true });
  try {
    await flushComponent();
    const model = view.findAll('MarSelect')[0]!;
    await trigger(model, 'onUpdate:modelValue', 'other');
    await trigger(model, 'onChange', 'other');

    const reasoning = view.findAll('MarSelect')[1]!;
    expect(
      reasoning.children
        .filter((option) => option.type === 'MarOption')
        .map((option) => option.props.value)
    ).toEqual(['low', 'max', 'ultra']);
    expect(reasoning.props.modelValue).toBe('ultra');
    expect(reasoning.props.disabled).toBeUndefined();
  } finally {
    view.unmount();
  }
});

it('does not submit validation started before a write freeze', async () => {
  const pending = Promise.withResolvers<boolean>();
  const validate = vi.fn(() => pending.promise);
  const request = vi.fn(async (path: string, _init?: RequestInit) =>
    path.endsWith('/models')
      ? { models: [{ id: 'current', name: 'Current', enabled: true, reasoningEfforts: ['high'] }] }
      : { configuration: { enabled: true, modelId: 'current', reasoningEffort: 'high' } }
  );
  const props = reactive({ request, writable: true });
  const view = renderComponent(PromptCompletionSettings, props, {}, { validate });
  try {
    await flushComponent();
    const save = view.findAll('MarButton').find((node) => node.props.type === 'primary')!;
    const first = trigger(save, 'onClick');
    const second = trigger(save, 'onClick');
    props.writable = false;
    await flushComponent();
    props.writable = true;
    await flushComponent();
    pending.resolve(true);
    await Promise.all([first, second]);
    expect(validate).toHaveBeenCalledOnce();
    expect(request.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(0);
    expect(view.findAll('MarForm')[0]?.props.disabled).toBe(false);
  } finally {
    pending.resolve(false);
    view.unmount();
  }
});
