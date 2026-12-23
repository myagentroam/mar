import { randomUUID } from 'node:crypto';
import { expect, type APIRequestContext } from '@playwright/test';
import { zip } from '../../../packages/server-core/test/support/connector-zip.js';
type Actor = { context: APIRequestContext; csrfToken: string };
export async function publishMiniAppFixture(actor: Actor) {
  const http = actor.context;
  const headers = { 'x-csrf-token': actor.csrfToken };

  const root = '/api/experimental/apps';
  const saved = await http.post(root + '?creationId=' + randomUUID(), {
    headers: { ...headers, 'content-type': 'application/zip' },
    data: zip([['index.html', '<main>Test</main>']])
  });
  expect(saved.ok(), String(saved.status())).toBe(true);
  const { appId, draftSnapshotId: snapshotId } = await saved.json();
  const app = root + '/' + appId;
  expect(
    (
      await http.post(app + '/publish', {
        headers,
        data: { snapshotId, expectedPublishedSnapshotId: null }
      })
    ).ok()
  ).toBe(true);
  return { app, appId: appId as string, snapshotId };
}
export async function verifyMiniAppChat(actor: Actor, nodeId: string, conversationId: string) {
  const http = actor.context;
  const headers = { 'x-csrf-token': actor.csrfToken };
  const { app, snapshotId } = await publishMiniAppFixture(actor);
  const launch = await http.post(app + '/runtime', { headers, data: {} });
  expect(launch.ok()).toBe(true);
  const { runtimeId, credential } = await launch.json();
  const path = '/api/experimental/app-runtime/' + runtimeId + '/agent';
  const runtime = { 'x-mar-app-runtime': credential };
  const data = { requestId: randomUUID(), text: 'mini-app-callback-fixture', callback: true };
  const send = () => http.post(path, { headers: runtime, data });
  expect((await send()).status()).toBe(409);
  expect(
    (
      await http.patch(app + '/settings', {
        headers,
        data: { snapshotId, revision: 0, changes: {}, chat: { nodeId, conversationId } }
      })
    ).ok()
  ).toBe(true);
  const response = await send();
  expect(await response.json()).toMatchObject({ requestId: data.requestId, accepted: true });
  await expect
    .poll(
      async () =>
        await (await http.get(path + '?requestId=' + data.requestId, { headers: runtime })).json(),
      { timeout: 30000 }
    )
    .toMatchObject({ requestId: data.requestId, status: 'success', data: { ok: true } });
  expect((await send()).ok()).toBe(true);
}
