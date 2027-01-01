import { UserFieldCipher } from '../../src/user-field-cipher.js';
import { expect, it } from 'vitest';
import {
  applyMiniAppSettings,
  describeMiniAppSettings,
  readMiniAppSetting
} from '../../src/mini-apps/mini-app-setting-values.js';
import { miniAppManifestSchema } from '@myagentroam/protocol';
const defs = miniAppManifestSchema.parse({
  settings: {
    token: { type: 'secret', required: true },
    flag: { type: 'boolean', default: true },
    count: { type: 'number', default: 42 },
    kind: { type: 'select', options: ['a', 'b'] }
  }
}).settings!;
it('stores only changed fields and does not expose a secret in the management projection', () => {
  const personal = applyMiniAppSettings({}, defs, { token: 'private', flag: false, count: 0 });
  expect(readMiniAppSetting(defs, 'flag', personal)).toBe(false);
  expect(readMiniAppSetting(defs, 'count', personal)).toBe(0);
  expect(readMiniAppSetting(defs, 'token', personal)).toBe('private');
  expect(JSON.stringify(describeMiniAppSettings(defs, personal))).not.toContain('private');
  expect(
    readMiniAppSetting(defs, 'flag', applyMiniAppSettings(personal, defs, { flag: null }))
  ).toBe(true);
  expect(() =>
    readMiniAppSetting(defs, 'token', applyMiniAppSettings(personal, defs, { token: null }))
  ).toThrow('CONFIG_REQUIRED');
  expect(() => readMiniAppSetting(defs, 'missing', personal)).toThrow('CONFIG_UNDECLARED');
  expect(readMiniAppSetting(defs, 'kind', personal)).toBeNull();
});
it('rejects invalid draft overrides and refuses to reinterpret retained secrets as strings', () => {
  const personal = applyMiniAppSettings({}, defs, { token: 'private' });
  const changed = {
    token: { type: 'string' as const },
    kind: { type: 'select' as const, options: ['a', 'c'] }
  };
  expect(readMiniAppSetting(changed, 'token', personal)).toBeNull();
  expect(JSON.stringify(describeMiniAppSettings(changed, personal))).not.toContain('private');
  expect(() => applyMiniAppSettings(personal, changed, { kind: 'c' }, defs)).toThrow(
    'CONFIG_INCOMPATIBLE'
  );
  expect(() => applyMiniAppSettings(personal, defs, { count: '3' })).toThrow('CONFIG_INVALID');
  expect(applyMiniAppSettings(personal, {}, { token: null })).toEqual({});
});

it('isolates settings by owner, app and purpose across server restarts', () => {
  const key = Buffer.alloc(32, 5);
  const settings = () =>
    new UserFieldCipher(key, 'mar:mini-app-settings:v1:encryption', 'APP_SETTINGS');
  const payload = settings().seal(1, 'appA', 'private setting');
  expect(payload.includes('private setting')).toBe(false);
  expect(settings().open(1, 'appA', payload)).toBe('private setting');
  expect(() => settings().open(2, 'appA', payload)).toThrow('APP_SETTINGS_DECRYPTION_FAILED');
  expect(() => settings().open(1, 'appB', payload)).toThrow('APP_SETTINGS_DECRYPTION_FAILED');
  expect(() => new UserFieldCipher(key, 'another', 'TEST').open(1, 'appA', payload)).toThrow(
    'TEST_DECRYPTION_FAILED'
  );
});

it('keeps prior selections when labels change and rejects labels as stored values', () => {
  const stored = applyMiniAppSettings({}, defs, { kind: 'b' });
  const updated = miniAppManifestSchema.parse({
    settings: {
      kind: {
        ...defs.kind,
        optionLabels: { b: 'Book' },
        locales: { 'zh-CN': { optionLabels: { b: '书' } } }
      }
    }
  }).settings!;
  expect(readMiniAppSetting(updated, 'kind', stored)).toBe('b');
  expect(describeMiniAppSettings(updated, stored).items[0]).toMatchObject({
    field: updated.kind,
    value: 'b'
  });
  for (const kind of ['Book', '书'])
    expect(() => applyMiniAppSettings(stored, updated, { kind })).toThrow('CONFIG_INVALID');
});
