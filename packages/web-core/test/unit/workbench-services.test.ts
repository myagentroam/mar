import { effectScope, ref } from 'vue';
import { it, expect, vi, afterEach } from 'vitest';
import { mountWorkbenchServices } from '../../src/service/workbench-services.js';

afterEach(() => vi.unstubAllGlobals());

it('publishes original owners only for the active workbench account and clears on disposal', () => {
  const page: { marServices?: { example: object } } = {};
  vi.stubGlobal('window', page);
  const account = ref('');
  const example = {};
  const lazy = vi.fn();
  const first = effectScope();
  first.run(() =>
    mountWorkbenchServices(account, {
      example,
      get lazy() {
        return lazy();
      }
    })
  );
  expect(page.marServices).toBeUndefined();
  account.value = 'a';
  expect(page.marServices?.example).toBe(example);
  expect(Object.isFrozen(page.marServices)).toBe(true);
  expect(Object.isFrozen(example)).toBe(false);
  const previous = page.marServices;
  account.value = 'b';
  expect(page.marServices).toBe(previous);
  expect(lazy).not.toHaveBeenCalled();
  account.value = '';
  expect(page.marServices).toBeUndefined();
  account.value = 'c';
  const second = effectScope();
  const replacement = {};
  second.run(() => mountWorkbenchServices(account, { example: replacement }));
  first.stop();
  expect(page.marServices?.example).toBe(replacement);
  second.stop();
  expect(page.marServices).toBeUndefined();
});
