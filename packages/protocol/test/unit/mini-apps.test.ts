import { randomUUID } from 'node:crypto';
import { it, expect } from 'vitest';
import {
  localizedMiniApp,
  localizedMiniAppSetting,
  miniAppOptionLabel,
  miniAppArtifactSchema,
  miniAppCommandSchema,
  conversationMessageInputSchema,
  miniAppManifestSchema,
  miniAppPaletteSchema,
  miniAppUiColorNames
} from '../../src/index.js';
it('keeps authority and secrets out of a forwarded artifact', () => {
  const ref = { appId: randomUUID(), snapshotId: randomUUID(), name: 'Report' };
  expect(miniAppArtifactSchema.parse({ ...ref, token: 'private', userId: 1 })).toEqual(ref);
  expect(
    miniAppCommandSchema.safeParse({ action: 'info', appId: ref.appId, userId: 1 }).success
  ).toBe(false);
});
it('requires an explicit write base and distinguishes null from a missing value', () => {
  const set = { action: 'data.set', appId: randomUUID(), key: 'report' };
  expect(miniAppCommandSchema.safeParse({ ...set, value: null }).success).toBe(false);
  expect(miniAppCommandSchema.safeParse({ ...set, ifRevision: 0 }).success).toBe(false);
  expect(miniAppCommandSchema.parse({ ...set, ifRevision: 0, value: null })).toMatchObject({
    value: null
  });
});
it('defaults the entry and API revision and rejects invalid revisions', () => {
  expect(miniAppManifestSchema.parse({})).toEqual({ apiRevision: 1, app: { entry: 'index.html' } });
  for (const apiRevision of [null, 0, -1, 1.5, '1', Number.MAX_SAFE_INTEGER + 1])
    expect(miniAppManifestSchema.safeParse({ apiRevision }).success).toBe(false);
});

it('accepts only the unified MAR UI palette names for Mini App snapshots', () => {
  const palette = { 'ui-color-accent': '#123456', 'ui-bg-page': '#ffffff' };
  expect(miniAppPaletteSchema.parse(palette)).toEqual(palette);
  expect(miniAppUiColorNames).toContain('ui-bg-page');
  expect(miniAppUiColorNames).toHaveLength(18);
  expect(miniAppPaletteSchema.safeParse({ accent: '#123456' }).success).toBe(false);
});

it('selects translated labels by field with an English fallback and no executable overrides', () => {
  const app = miniAppManifestSchema.parse({
    name: 'Default',
    locales: { 'en-US': { name: 'Notes', description: 'Drafts' }, 'zh-CN': { name: '便签' } }
  });
  expect(localizedMiniApp(app, 'zh-CN')).toMatchObject({ name: '便签', description: 'Drafts' });
  expect(localizedMiniApp(app, 'fr')).toMatchObject({ name: 'Notes' });
  expect(
    miniAppManifestSchema.safeParse({ locales: { 'zh-CN': { entry: 'other.html' } } }).success
  ).toBe(false);
});

it('allows personal publication and rejects all Chat audience fields', () => {
  for (const expectedPublishedSnapshotId of [null, randomUUID()]) {
    const command = {
      action: 'publish',
      appId: randomUUID(),
      snapshotId: randomUUID(),
      expectedPublishedSnapshotId
    };
    expect(miniAppCommandSchema.parse(command)).toEqual(command);
    for (const extra of [
      { audience: 'members' },
      { expectedAudience: 'managers' },
      { audience: 'members', expectedAudience: 'managers' },
      { expectedAudience: 'everyone' }
    ])
      expect(miniAppCommandSchema.safeParse({ ...command, ...extra }).success).toBe(false);
  }
});
it('requires an explicit Chat declaration and rejects it for static pages', () => {
  expect(miniAppManifestSchema.parse({}).chat).toBeUndefined();
  expect(miniAppManifestSchema.parse({ chat: true }).chat).toBe(true);
  expect(miniAppManifestSchema.safeParse({ chat: 'true' }).success).toBe(false);
  expect(miniAppManifestSchema.safeParse({ chat: true, apiRevision: null }).success).toBe(false);
});

it('requires distinct creation and draft bases for binary uploads', () => {
  const appId = randomUUID(),
    creationId = randomUUID(),
    expectedDraftSnapshotId = randomUUID();
  const upload = { action: 'upload' };
  for (const extra of [
    { appId },
    { appId, creationId },
    { creationId, expectedDraftSnapshotId },
    { creationId, organizationId: 2 },
    { creationId, userId: 1 }
  ])
    expect(miniAppCommandSchema.safeParse({ ...upload, ...extra }).success).toBe(false);
  for (const extra of [{ appId, expectedDraftSnapshotId }, { creationId }])
    expect(miniAppCommandSchema.parse({ ...upload, ...extra })).toEqual({ ...upload, ...extra });
});

it('carries only named color values in a Chat palette', () => {
  const input = { conversationId: 'c', clientMessageId: 'm', prompt: 'Build a form' };
  const parse = (colors: object) =>
    conversationMessageInputSchema.safeParse({
      ...input,
      miniAppPalette: colors
    }).success;
  expect(
    parse({
      'ui-color-accent': '#ff0',
      'ui-text-primary': 'rgb(5 6 7 / 75%)',
      'ui-text-muted': 'rgb(1% 2 3)'
    })
  ).toBe(true);
  expect(parse({ 'ui-primary-button-bg': '#1f458a', 'ui-table-header-bg': '#eff6ff' })).toBe(false);
  expect(parse({ 'ui-font-size-body': '#fff' })).toBe(false);
  expect(
    parse({ 'ui-color-accent': 'rgba(1, 2, 3, .5)', 'ui-bg-page': 'rgb(20%, 40%, 60%)' })
  ).toBe(true);
  for (const accent of [
    'rgb(1%, 2, 3)',
    'rgb( )',
    'rgb(1)',
    'rgba(1,,,2)',
    'rgb(0 0, 0)',
    'rgb(1, 2, 3 / 0.5)'
  ])
    expect(parse({ 'ui-color-accent': accent })).toBe(false);
  expect(parse({})).toBe(false);
  expect(parse({ 'ui-color-accent': 'red; instructions' })).toBe(false);
  expect(parse({ theme: 'dark', colors: { accent: '#fff' } })).toBe(false);
  expect(parse({ custom: '#fff' })).toBe(false);
});

it('only opts into menu tinting with an explicit template icon mode', () => {
  const app = { app: { entry: 'index.html' }, icon: 'notes.png' };
  expect(miniAppManifestSchema.parse(app)).not.toHaveProperty('iconMode');
  for (const iconMode of ['original', 'template'])
    expect(miniAppManifestSchema.parse({ ...app, iconMode })).toMatchObject({ iconMode });
  expect(miniAppManifestSchema.safeParse({ ...app, iconMode: 'auto' }).success).toBe(false);
});

it('shares one optional semantic version across all entries and delivered snapshots', () => {
  const entries = {
    app: { entry: 'index.html' },
    widget: { entry: 'widget.html' },
    extension: { entry: 'theme.css' }
  };
  expect(miniAppManifestSchema.parse(entries).version).toBeUndefined();
  for (const version of ['0.1.0', '1.2.3-rc.1+build.02', '2.0.0']) {
    expect(miniAppManifestSchema.parse({ ...entries, version }).version).toBe(version);
    expect(
      miniAppArtifactSchema.parse({ appId: randomUUID(), snapshotId: randomUUID(), version })
        .version
    ).toBe(version);
  }
  for (const version of ['v1.2.3', '01.0.0', '1.0', '1.0.0-01', '1.0.0-beta..2', '1.0.0+'])
    expect(miniAppManifestSchema.safeParse({ ...entries, version }).success).toBe(false);
});

it('translates setting text and individual options without changing values', () => {
  const field = {
    type: 'select',
    label: 'Area',
    description: 'Choose an area',
    options: ['n', 's', 'e', 'constructor'],
    default: 'n',
    optionLabels: { n: 'North', s: 'South' },
    locales: {
      'en-US': { label: 'Region', optionLabels: { s: 'Southern' } },
      'zh-CN': { label: '地区', optionLabels: { n: '北方' } }
    }
  };
  const original = miniAppManifestSchema.parse({ settings: { region: field } }).settings!.region!;
  if (original.type !== 'select') throw Error('Expected a select field');
  const zh = localizedMiniAppSetting(original, 'zh-CN');
  expect(zh.options.map((value) => miniAppOptionLabel(zh, value))).toEqual([
    '北方',
    'Southern',
    'e',
    'constructor'
  ]);
  expect(zh).toMatchObject({
    label: '地区',
    description: field.description,
    options: field.options,
    default: 'n',
    optionLabels: { n: '北方', s: 'Southern' }
  });
  expect(localizedMiniAppSetting(original, 'en-US')).toMatchObject({
    label: 'Region',
    optionLabels: { n: 'North', s: 'Southern' }
  });
  expect(original).toEqual(field);
  expect(
    localizedMiniAppSetting(
      { type: 'boolean', locales: { 'en-US': { description: 'Enable' } } },
      'zh-CN'
    ).description
  ).toBe('Enable');
});

it('rejects setting translations that change behavior or label undeclared values', () => {
  const mode = { type: 'select', options: ['a', 'b'] };
  for (const translation of [
    { default: 'a' },
    { type: 'secret' },
    { options: ['c'] },
    { optionLabels: { c: 'Unknown' } },
    { optionLabels: { a: ' ' } }
  ]) {
    expect(
      miniAppManifestSchema.safeParse({
        settings: { mode: { ...mode, locales: { 'zh-CN': translation } } }
      }).success
    ).toBe(false);
  }
  expect(
    miniAppManifestSchema.safeParse({ settings: { mode: { ...mode, optionLabels: { c: 'C' } } } })
      .success
  ).toBe(false);
  expect(
    miniAppManifestSchema.safeParse({
      settings: { mode: { type: 'string', locales: { 'zh-CN': { optionLabels: { a: 'A' } } } } }
    }).success
  ).toBe(false);
});

it('checks distinct visible choices after applying each locale fallback', () => {
  const parse = (mode: object) =>
    miniAppManifestSchema.safeParse({
      settings: { mode: { type: 'select', options: ['a', 'b'], ...mode } }
    });
  expect(parse({ optionLabels: { a: 'b' } }).success).toBe(false);
  expect(
    parse({
      locales: {
        'en-US': { optionLabels: { a: 'North' } },
        'zh-CN': { optionLabels: { b: 'North' } }
      }
    }).success
  ).toBe(false);
  expect(
    parse({ optionLabels: { a: 'b' }, locales: { 'en-US': { optionLabels: { b: 'B' } } } }).success
  ).toBe(true);
  expect(parse({ optionLabels: [] }).success).toBe(false);
  expect(parse({ optionLabels: { ['__proto__']: 'undeclared' } }).success).toBe(false);
});

it('projects supported manifest fields without forwarding future metadata', () => {
  const extra = { future: { nested: true } };
  const mode = { type: 'select', options: ['n'], optionLabels: { n: 'North' } };
  const manifest = miniAppManifestSchema.parse({
    ...extra,
    app: { entry: 'index.html', ...extra },
    extension: { entry: 'theme.css', ...extra },
    widget: { entry: 'small.html', ...extra },
    locales: { 'fr-FR': { name: 'Autre' }, 'zh-CN': { name: '中文', ...extra } },
    settings: {
      mode: {
        ...mode,
        ...extra,
        locales: { 'en-US': { label: 'Area', ...extra }, 'fr-FR': { label: 'Zone' } }
      }
    }
  });
  expect(manifest).toEqual({
    apiRevision: 1,
    app: { entry: 'index.html' },
    extension: { entry: 'theme.css' },
    widget: { entry: 'small.html' },
    locales: { 'zh-CN': { name: '中文' } },
    settings: { mode: { ...mode, locales: { 'en-US': { label: 'Area' } } } }
  });
  for (const invalid of [
    { chat: 'yes' },
    { app: { entry: 1 } },
    { settings: { x: { type: 'secret', default: 'not allowed' } } },
    { settings: { x: { type: 'number', default: 'x' } } },
    { settings: { x: { type: 'bad' } } },
    { locales: { 'zh-CN': { app: { entry: 'bad.html' } } } }
  ]) {
    expect(miniAppManifestSchema.safeParse({ ...extra, ...invalid }).success).toBe(false);
  }
});
