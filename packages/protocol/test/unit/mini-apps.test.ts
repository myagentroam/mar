import { randomUUID } from 'node:crypto';
import { it, expect } from 'vitest';
import {
  localizedMiniApp,
  miniAppArtifactSchema,
  miniAppCommandSchema,
  miniAppManifestSchema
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
it('keeps explicit static pages independent of settings and defaults the entry', () => {
  expect(miniAppManifestSchema.parse({ apiRevision: null })).toEqual({
    apiRevision: null,
    entry: 'index.html'
  });
  expect(
    miniAppManifestSchema.safeParse({ apiRevision: null, settings: { key: { type: 'secret' } } })
      .success
  ).toBe(false);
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

it('checks the audience reviewed for an organization release', () => {
  const command = {
    action: 'publish',
    appId: randomUUID(),
    snapshotId: randomUUID(),
    expectedPublishedSnapshotId: randomUUID(),
    audience: 'members',
    expectedAudience: 'managers'
  };
  expect(miniAppCommandSchema.parse(command)).toEqual(command);
  const { expectedAudience: _, ...missing } = command;
  expect(miniAppCommandSchema.safeParse(missing).success).toBe(false);
  expect(
    miniAppCommandSchema.safeParse({ ...missing, expectedPublishedSnapshotId: null }).success
  ).toBe(true);
  expect(
    miniAppCommandSchema.safeParse({ ...command, expectedPublishedSnapshotId: null }).success
  ).toBe(false);
  expect(miniAppCommandSchema.safeParse({ ...command, audience: undefined }).success).toBe(false);
  expect(miniAppCommandSchema.safeParse({ ...command, expectedAudience: 'everyone' }).success).toBe(
    false
  );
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
    { creationId, userId: 1 }
  ])
    expect(miniAppCommandSchema.safeParse({ ...upload, ...extra }).success).toBe(false);
  for (const extra of [
    { appId, expectedDraftSnapshotId },
    { creationId, organizationId: 2 }
  ])
    expect(miniAppCommandSchema.parse({ ...upload, ...extra })).toEqual({ ...upload, ...extra });
});
