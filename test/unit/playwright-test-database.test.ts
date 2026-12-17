import { afterEach, expect, it, vi } from 'vitest';
import { resolvePlaywrightTestDatabase } from '../e2e/support/playwright-test-database.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

it('preserves the run hash when a long database prefix limits the readable part', () => {
  const prefix = 't'.repeat(45);
  vi.stubEnv('MAR_TEST_DATABASE_ADMIN_URL', 'mysql://test@localhost/');
  vi.stubEnv('MAR_TEST_DATABASE_PREFIX', prefix);
  const common = 'a'.repeat(32);
  const one = resolvePlaywrightTestDatabase(common + '-one');
  const two = resolvePlaywrightTestDatabase(common + '-two');
  expect(one.databaseName.startsWith(prefix + '_')).toBe(true);
  expect(one.databaseName.length).toBeLessThanOrEqual(64);
  expect(one.databaseName).not.toBe(two.databaseName);
  expect(new URL(one.databaseUrl).pathname).toBe('/' + one.databaseName);
  vi.stubEnv('MAR_TEST_DATABASE_PREFIX', 't'.repeat(52));
  expect(() => resolvePlaywrightTestDatabase(common)).toThrow('MAR_TEST_DATABASE_PREFIX_INVALID');
});
