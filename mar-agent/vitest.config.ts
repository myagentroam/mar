import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    exclude: [...configDefaults.exclude, 'test/runs/**', 'test/performance/**'],
    include: ['test/**/*.test.ts', 'test/**/*.spec.ts'],
    testTimeout: 15_000,
    hookTimeout: 15_000
  }
});
