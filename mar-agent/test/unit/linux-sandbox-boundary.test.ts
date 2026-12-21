import { describe, expect, it } from 'vitest';
import * as entry from '../../src/sandbox/linux/index.js';

describe('Linux sandbox public boundary', () => {
  it('exports the executor, policy version and capability probe', () => {
    expect(entry.BubblewrapSandboxExecutor).toBeTypeOf('function');
    expect(entry.LINUX_BUBBLEWRAP_SANDBOX_POLICY_VERSION).toBeTypeOf('number');
    expect(entry.probeBubblewrapSandbox).toBeTypeOf('function');
  });
});
