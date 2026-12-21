import { describe, expect, it } from 'vitest';
import { secretEnvironment, supportsSecretEnvironment } from '../../src/secret-environment.js';

describe('shared process secret environment', () => {
  it('applies ordered overrides and checks final effective limits', () => {
    expect(
      secretEnvironment([
        ['TOKEN', 'node'],
        ['TOKEN', 'personal']
      ])
    ).toEqual({ TOKEN: 'personal' });
    expect(Object.hasOwn(secretEnvironment([['__proto__', 'literal-value']]), '__proto__')).toBe(
      true
    );
    expect(() =>
      secretEnvironment(Array.from({ length: 129 }, (_, i) => [`KEY_${i}`, 'value'] as const))
    ).toThrow('SECRET_ENVIRONMENT_LIMIT_EXCEEDED');
    expect(() => secretEnvironment([['KEY', 'x'.repeat(65536)]])).toThrow(
      'SECRET_ENVIRONMENT_LIMIT_EXCEEDED'
    );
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

import { ComposerSecrets } from '../../src/composer-secrets.js';
import { serializeComposerTag } from '@myagentroam/protocol';
describe('Composer secret admission', () => {
  it('keeps values private and checks owner, target, selection, collisions and exact expiry', () => {
    let now = 100;
    const store = new ComposerSecrets(() => now);
    const target = { nodeId: 'n', workspaceId: 'w' };
    const base = { TOKEN: 'personal' };
    const item = store.create(1, target, base, { value: 'fixture-only' });
    expect(item.name).toMatch(/^TMPKEY_[a-f0-9]{16}$/);
    const prompt = serializeComposerTag('mar_references', {
      references: [{ type: 'secret', name: item.name, temporaryId: item.temporaryId }]
    });
    expect(JSON.stringify([store.list(1, target, base), prompt, item])).not.toContain(
      'fixture-only'
    );
    expect(store.resolve(1, target, base, 'hi')).toBeUndefined();
    expect(store.list(2, target, {})).toEqual([]);
    expect(() => store.resolve(2, target, base, prompt)).toThrow('SECRET_NOT_FOUND');
    expect(() => store.resolve(1, { ...target, workspaceId: 'other' }, base, prompt)).toThrow(
      'SECRET_NOT_FOUND'
    );
    expect(() => store.create(1, target, base, { name: 'TOKEN', value: 'collision' })).toThrow(
      'SECRET_ALREADY_EXISTS'
    );
    expect(() => store.create(1, target, base, { name: 'tmp-key', value: 'invalid' })).toThrow(
      'SECRET_NAME_INVALID'
    );
    now += 86400000 - 1;
    expect(store.resolve(1, target, base, prompt)).toEqual([
      {
        name: item.name,
        value: 'fixture-only',
        temporaryId: item.temporaryId,
        expiresAt: item.expiresAt
      }
    ]);
    now++;
    expect(() => store.resolve(1, target, base, prompt)).toThrow('SECRET_NOT_FOUND');
    expect(store.list(1, target, base)).toEqual([{ name: 'TOKEN' }]);
  });
  it('claims a new chat secret once and never exposes it to another conversation', () => {
    const store = new ComposerSecrets();
    const item = store.create(
      1,
      { draftId: 'draft' },
      {},
      { name: 'API_TOKEN', value: 'fixture-only' }
    );
    const prompt = serializeComposerTag('mar_references', {
      references: [{ type: 'secret', name: item.name, temporaryId: item.temporaryId }]
    });
    const target = { nodeId: 'n', conversationId: 'first' };
    expect(store.resolve(1, target, {}, prompt)).toEqual([
      {
        name: 'API_TOKEN',
        value: 'fixture-only',
        temporaryId: item.temporaryId,
        expiresAt: item.expiresAt
      }
    ]);
    expect(store.list(1, target, {})).toEqual([item]);
    expect(() => store.resolve(1, { ...target, conversationId: 'second' }, {}, prompt)).toThrow(
      'SECRET_NOT_FOUND'
    );
  });
});
