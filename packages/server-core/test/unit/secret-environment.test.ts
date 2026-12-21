import { describe, expect, it } from 'vitest';
import { secretEnvironment, supportsSecretEnvironment } from '../../src/secret-environment.js';

describe('shared process secret environment', () => {
  it('applies ordered overrides without limiting the aggregate environment', () => {
    expect(
      secretEnvironment([
        ['TOKEN', 'node'],
        ['TOKEN', 'personal']
      ])
    ).toEqual({ TOKEN: 'personal' });
    expect(Object.hasOwn(secretEnvironment([['__proto__', 'literal-value']]), '__proto__')).toBe(
      true
    );
    const entries = Array.from({ length: 129 }, (_, i) => ['KEY_' + i, 'x'.repeat(512)] as const);
    expect(Object.entries(secretEnvironment(entries))).toEqual(entries);
  });
  it('requires a known stable Node version supporting environment injection', () => {
    for (const version of ['0.1.4', '0.9.63', '1.0.0'])
      expect(supportsSecretEnvironment(JSON.stringify({ nodeAppVersion: version }))).toBe(true);
    for (const metadata of [
      undefined,
      '{}',
      '{',
      '{"nodeAppVersion":"0.1.3"}',
      '{"nodeAppVersion":"1.0.0-beta"}'
    ])
      expect(supportsSecretEnvironment(metadata)).toBe(false);
  });
});
