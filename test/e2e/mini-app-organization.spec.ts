import { once } from 'node:events';
// @ts-expect-error The production Server owns this runtime-only WebSocket client dependency.
import { WebSocket } from '../../ee/server/node_modules/ws/wrapper.mjs';
import { createConnection } from 'mysql2/promise';
import { randomUUID } from 'node:crypto';
import { expect, request, test, type APIRequestContext } from '@playwright/test';
import { createEnterpriseTestServer } from './support/enterprise-test-server.js';
import { createPlaywrightTestLicenseDocument } from './support/playwright-test-license.js';
import { zip } from '../../packages/server-core/test/support/connector-zip.js';

test('Enterprise Mini Apps use real organization roles and revoke only the departing member', async () => {
  const server = await createEnterpriseTestServer('mini-org');
  const clients: APIRequestContext[] = [];
  const root = '/api/experimental/apps';
  let reset: (() => Promise<void>) | undefined;
  async function session(username: string, initial: string) {
    const api = await request.newContext({ baseURL: server.baseURL });
    clients.push(api);
    const login = await api.post('/api/auth/login', { data: { username, password: initial } });
    expect(login.status()).toBe(200);
    const password = randomUUID() + 'aA1!';
    const change = await api.post('/api/auth/change-password', {
      headers: { 'x-csrf-token': (await login.json()).csrfToken },
      data: { currentPassword: initial, password }
    });
    expect(change.status()).toBe(200);
    const headers = { 'x-csrf-token': (await change.json()).csrfToken, origin: server.baseURL };
    if (username === 'admin')
      reset = async () => {
        expect(
          (
            await api.post('/api/auth/change-password', {
              headers,
              data: { currentPassword: password, password: initial }
            })
          ).status()
        ).toBe(200);
      };
    return async (
      path: string,
      method = 'GET',
      data?: unknown,
      status: number | readonly number[] = 200
    ) => {
      const r = await api.fetch(path, {
        method,
        data,
        headers: {
          ...headers,
          ...(Buffer.isBuffer(data) ? { 'content-type': 'application/zip' } : {})
        }
      });
      expect(
        typeof status === 'number' ? [status] : status,
        method + ' ' + path.split('?')[0] + ' ' + (r.ok() ? '' : (await r.json()).error?.code)
      ).toContain(r.status());
      if (r.ok() && path.endsWith('/source')) return r.body();
      return r.status() === 204 ? undefined : r.json();
    };
  }
  try {
    const admin = await session('admin', server.initialPassword);
    await admin('/api/license/import', 'POST', { document: createPlaywrightTestLicenseDocument() });
    const org = async (name: string, parentOrganizationId: number) =>
      (await admin('/api/organizations', 'POST', { name, parentOrganizationId }, 201)).organization
        .id;
    const parent = await org('Team', 1),
      child = await org('Project', parent),
      other = await org('Outside', 1);
    async function user(username: string, role: string, organizationId: number) {
      const created = await admin(
        '/api/enterprise/users',
        'POST',
        { username, role, organizationId },
        201
      );
      return { id: created.user.id, call: await session(username, created.temporaryPassword) };
    }
    const manager = await user('org-manager', 'ORG_ADMIN', parent),
      a = await user('member-a', 'MEMBER', child),
      b = await user('member-b', 'MEMBER', child);
    expect((await manager.call(root + '/organizations')).directory).toEqual([
      { id: parent, name: 'Team', parentOrganizationId: null },
      { id: child, name: 'Project', parentOrganizationId: parent }
    ]);
    expect((await a.call(root + '/organizations')).directory).toEqual([
      { id: child, name: 'Project', parentOrganizationId: null }
    ]);
    const pack = zip([
      ['index.html', 'report'],
      [
        'app.json',
        JSON.stringify({ settings: { secret: { type: 'secret' }, flag: { type: 'boolean' } } })
      ]
    ]);
    const create = (orgId: number) =>
      root + '?organizationId=' + orgId + '&creationId=' + randomUUID();
    const temporary = await user('lifecycle', 'MEMBER', child);
    const memberId = temporary.id;
    const memberUrl = '/api/enterprise/users/' + memberId + '/status';
    const deleteUrl = '/api/management/users/' + memberId;
    await admin(memberUrl, 'PATCH', { enabled: false }, 204);
    await temporary.call('/api/auth/me', 'GET', undefined, 401);
    const initialImpact = (await admin(deleteUrl + '/deletion-summary')).summary;
    await admin(memberUrl, 'PATCH', { enabled: true }, 204);
    await admin(memberUrl, 'PATCH', { enabled: false }, 204);
    await admin(deleteUrl, 'DELETE', initialImpact, 409);
    const latest = (await admin(deleteUrl + '/deletion-summary')).summary;
    expect(latest.suspension).toBeGreaterThan(initialImpact.suspension);
    await admin(deleteUrl, 'DELETE', latest, 204);
    const empty = await org('App owner', parent);
    const owned = await manager.call(create(empty), 'POST', pack);
    expect(
      (await admin('/api/organizations/' + empty + '/deletion-summary')).summary
    ).toMatchObject({ blockers: { apps: 1, tokens: 0 } });
    expect(await admin('/api/organizations/' + empty, 'DELETE', undefined, 400)).toMatchObject({
      error: { code: 'ORGANIZATION_NOT_EMPTY' }
    });
    await manager.call(root + '/' + owned.appId, 'DELETE', undefined, 204);
    const preview = async (id: number) =>
      (await admin('/api/organizations/' + id + '/deletion-summary')).summary;
    await admin('/api/organizations/' + empty, 'DELETE', await preview(empty), 204);
    await manager.call(create(empty), 'POST', pack, 404);
    await test.step('organization deletion and first reference cannot both commit', async () => {
      const race = await org('Concurrent owner', parent);
      const confirmation = await preview(race);
      const [created, removed] = await Promise.all([
        manager.call(create(race), 'POST', pack, [200, 404]),
        admin('/api/organizations/' + race, 'DELETE', confirmation, [204, 400])
      ]);
      if (removed === undefined) {
        expect(created).toMatchObject({ error: { code: 'APP_NOT_FOUND' } });
      } else {
        expect(removed).toMatchObject({ error: { code: 'ORGANIZATION_NOT_EMPTY' } });
        expect(created.appId).toBeTruthy();
        await manager.call(root + '/' + created.appId, 'DELETE', undefined, 204);
        await admin('/api/organizations/' + race, 'DELETE', confirmation, 204);
      }
    });
    await test.step('managing an organization does not grant access to member drafts', async () => {
      const draft = await a.call(root + '?creationId=' + randomUUID(), 'POST', pack);
      const personal = root + '/' + draft.appId;
      const source = personal + '/snapshots/' + draft.draftSnapshotId + '/source';
      await manager.call(personal, 'GET', undefined, 404);
      await manager.call(source, 'GET', undefined, 404);
      const copy = await manager.call(create(child), 'POST', await a.call(source));
      expect(copy.appId).not.toBe(draft.appId);
      expect(copy.publishedSnapshotId).toBeNull();
      await manager.call(root + '/' + copy.appId, 'DELETE', undefined, 204);
      await a.call(personal, 'DELETE', undefined, 204);
    });
    await test.step('copy a personal draft to the organization without its settings or release', async () => {
      const original = await manager.call(root + '?creationId=' + randomUUID(), 'POST', pack);
      const personal = root + '/' + original.appId;
      await manager.call(personal + '/publish', 'POST', {
        snapshotId: original.draftSnapshotId,
        expectedPublishedSnapshotId: null
      });
      await manager.call(personal + '/settings', 'PATCH', {
        snapshotId: original.draftSnapshotId,
        revision: 0,
        changes: { secret: 'private', flag: true }
      });
      const source = await manager.call(
        personal + '/snapshots/' + original.draftSnapshotId + '/source'
      );
      const copy = await manager.call(create(child), 'POST', source);
      expect(copy.appId).not.toBe(original.appId);
      expect(copy.publishedSnapshotId).toBeNull();
      const address = root + '/' + copy.appId;
      expect(await manager.call(address + '/settings?draft=true')).toMatchObject({ revision: 0 });
      await a.call(address, 'GET', undefined, 404);
      await manager.call(address, 'DELETE', undefined, 204);
      expect((await manager.call(personal)).publishedSnapshotId).toBe(original.draftSnapshotId);
    });
    await manager.call(create(other), 'POST', pack, 404);
    await a.call(create(child), 'POST', pack, 404);
    const { appId, draftSnapshotId: snapshotId } = await manager.call(create(child), 'POST', pack);
    const app = root + '/' + appId;
    await a.call(app, 'GET', undefined, 404);
    const grants = '/api/resource-grants';
    const subject = { resourceType: 'MINI_APP', miniAppId: appId };
    const listGrants = grants + '?resourceType=MINI_APP&miniAppId=' + appId;
    const publishedSource = app + '/published/' + snapshotId + '/source';
    const release = { snapshotId, expectedPublishedSnapshotId: null };
    await manager.call(app + '/publish', 'POST', release);
    await a.call(app, 'GET', undefined, 404);
    const draftId =
      await test.step('publishing never grants access and legacy audience edits fail closed', async () => {
        const reviewed = { snapshotId, expectedPublishedSnapshotId: snapshotId };
        const update = await manager.call(
          app + '/snapshots?expectedDraftSnapshotId=' + snapshotId,
          'POST',
          zip([['index.html', 'unpublished changes']])
        );
        const stale = { ...reviewed, snapshotId: update.draftSnapshotId, audience: 'members' };
        await manager.call(
          app + '/publish',
          'POST',
          { ...stale, expectedAudience: 'members' },
          400
        );
        await manager.call(app + '/publish', 'POST', stale, 400);
        await a.call(app, 'GET', undefined, 404);
        return update.draftSnapshotId as string;
      });
    await test.step('direct and inherited use grants are independent of management', async () => {
      const direct = await manager.call(
        grants,
        'POST',
        { ...subject, targetType: 'USER', targetUserId: a.id },
        201
      );
      expect(await a.call(app)).toMatchObject({ canManage: false });
      await b.call(app, 'GET', undefined, 404);
      expect(
        await manager.call(
          grants,
          'POST',
          { ...subject, targetType: 'ORGANIZATION', targetOrganizationId: other },
          403
        )
      ).toMatchObject({ error: { code: 'RBAC_SCOPE_DENIED' } });
      const leaf = await org('Nested', child);
      const nested = await user('nested-member', 'MEMBER', leaf);
      await nested.call(app, 'GET', undefined, 404);
      const inherited = await manager.call(
        grants,
        'POST',
        { ...subject, targetType: 'ORGANIZATION', targetOrganizationId: parent },
        201
      );
      expect((await manager.call(listGrants)).grants).toHaveLength(2);
      expect(await nested.call(app)).toMatchObject({ canManage: false });
      const relocate = (parentOrganizationId: number) =>
        admin('/api/organizations/' + leaf, 'PATCH', { parentOrganizationId });
      await relocate(other);
      await nested.call(app, 'GET', undefined, 404);
      await relocate(child);
      expect(await nested.call(app)).toMatchObject({ canManage: false });
      expect(await b.call(app)).toMatchObject({ canManage: false });
      await manager.call(grants + '/' + inherited.id, 'DELETE', undefined, 204);
      await b.call(app, 'GET', undefined, 404);
      await a.call(app);
      const draftSource = app + '/published/' + draftId + '/source';
      await manager.call(draftSource, 'GET', undefined, 404);
      await a.call(draftSource, 'GET', undefined, 404);
      const publishedZip = await manager.call(app + '/snapshots/' + snapshotId + '/source');
      expect(await a.call(publishedSource)).toEqual(publishedZip);
      expect(await manager.call(publishedSource)).toEqual(publishedZip);
      await manager.call(app + '/discard-draft', 'POST', {
        expectedPublishedSnapshotId: snapshotId,
        snapshotId: draftId
      });
      await manager.call(grants + '/' + direct.id, 'DELETE', undefined, 204);
      await a.call(publishedSource, 'GET', undefined, 404);
      await a.call(app, 'GET', undefined, 404);
      await manager.call(
        grants,
        'POST',
        { ...subject, targetType: 'ORGANIZATION', targetOrganizationId: child },
        201
      );
    });
    expect(await a.call(app)).toMatchObject({ canManage: false, canShare: false });
    await a.call(app + '/snapshots/' + snapshotId + '/source', 'GET', undefined, 404);
    const defaults = {
      snapshotId,
      revision: 0,
      changes: { flag: false },
      defaultEnabled: true,
      externalSharing: true
    };
    await manager.call(app + '/defaults', 'PATCH', defaults);
    await a.call(app + '/settings', 'PATCH', {
      snapshotId,
      revision: 0,
      changes: { secret: 'fixture-value', flag: true }
    });
    const share = { snapshotId, days: 1, publicAccess: true };
    const left = await a.call(app + '/shares', 'POST', share),
      right = await b.call(app + '/shares', 'POST', share);
    const guest = await request.newContext({ baseURL: server.baseURL });
    clients.push(guest);
    expect((await guest.get(publishedSource)).status()).toBe(401);
    async function open(shareId: string, status = 200) {
      const response = await guest.post(app + '/runtime', { data: { shareId } });
      expect(response.status()).toBe(status);
      return response.json();
    }
    const first = await open(left.id),
      second = await open(right.id);
    const data = async (run: typeof first) =>
      guest.get('/api/experimental/app-runtime/' + run.runtimeId + '/data?key=probe', {
        headers: { 'x-mar-app-runtime': run.credential }
      });
    const config = async (run: typeof first, key: string) => {
      const r = await guest.get(
        '/api/experimental/app-runtime/' + run.runtimeId + '/config?key=' + key,
        { headers: { 'x-mar-app-runtime': run.credential } }
      );
      expect(r.status()).toBe(200);
      return (await r.json()).value;
    };
    expect(await config(first, 'secret')).toBe('fixture-value');
    expect(await config(second, 'secret')).toBeNull();
    expect(await config(second, 'flag')).toBe(false);
    const before = await data(first);
    expect(before.status()).toBe(200);
    const write = await guest.put(before.url(), {
      headers: { 'x-mar-app-runtime': first.credential },
      data: { value: 'private data', ifRevision: (await before.json()).revision }
    });
    expect(write.status()).toBe(200);
    expect(await (await data(second)).json()).toMatchObject({ exists: false });
    const revoked = await a.call(app + '/shares', 'POST', share);
    await a.call(app + '/preferences', 'PATCH', { enabled: false });
    expect(await a.call(publishedSource)).toEqual(
      await manager.call(app + '/snapshots/' + snapshotId + '/source')
    );
    expect((await data(first)).status()).toBe(403);
    expect((await data(second)).status()).toBe(200);
    await open(left.id, 403);
    await a.call(app + '/shares', 'POST', share, 403);
    expect((await a.call(app + '/shares')).items).toHaveLength(2);
    await a.call(app + '/shares/' + revoked.id, 'DELETE', undefined, 204);
    await open(left.id, 403);
    await a.call(app + '/preferences', 'PATCH', { enabled: true });
    await open(revoked.id, 403);
    const fresh = await open(left.id);
    const move = (organizationId: number) =>
      admin('/api/enterprise/users/' + a.id + '/membership', 'PATCH', {
        role: 'MEMBER',
        organizationId
      });
    await test.step('an overlapping user grant preserves access across moves until the last grant is revoked', async () => {
      const direct = await admin(
        grants,
        'POST',
        { ...subject, targetType: 'USER', targetUserId: a.id },
        201
      );
      await move(other);
      expect((await data(fresh)).status()).toBe(200);
      expect(await config(fresh, 'secret')).toBe('fixture-value');
      await test.step('revocation while disabled must not revive shares or secrets on return', async () => {
        const db = await createConnection(server.databaseUrl);
        try {
          await db.execute('UPDATE users SET enabled=0 WHERE id=?', [a.id]);
          await admin(grants + '/' + direct.id, 'DELETE', undefined, 204);
          await db.execute('UPDATE users SET enabled=1 WHERE id=?', [a.id]);
        } finally {
          await db.end();
        }
      });
    });
    expect((await data(fresh)).status()).toBe(403);
    await open(left.id, 403);
    await a.call(app, 'GET', undefined, 404);
    expect((await data(second)).status()).toBe(200);
    await move(child);
    await move(other);
    await a.call(app, 'GET', undefined, 404);
    await move(child);
    await open(left.id, 403);
    expect((await a.call(app + '/shares')).items).toEqual([]);
    expect((await b.call(app + '/shares')).items).toHaveLength(1);
    const returned = await open((await a.call(app + '/shares', 'POST', share)).id);
    expect(await config(returned, 'secret')).toBeNull();
    expect(await config(returned, 'flag')).toBe(true);
    expect(await (await data(returned)).json()).toMatchObject({
      exists: true,
      value: 'private data'
    });
    await manager.call(app + '/defaults', 'PATCH', {
      ...defaults,
      revision: 1,
      externalSharing: false
    });
    expect((await data(second)).status()).toBe(403);
    await open(right.id, 403);
    await manager.call(app + '/defaults', 'PATCH', { ...defaults, revision: 2 });
    await open(right.id, 403);
    await test.step('withdrawal closes published runs and share links but preserves grants, drafts and data', async () => {
      const grant = await a.call(app + '/shares', 'POST', share);
      const shared = await open(grant.id);
      const ticket = await manager.call(app + '/preview', 'POST', { snapshotId });
      const preview = await manager.call(app + '/runtime', 'POST', {
        token: new URL(ticket.url, server.baseURL).hash.slice('#preview='.length)
      });
      const queued = await manager.call(app + '/preview', 'POST', { snapshotId });
      await manager.call(app + '/preferences', 'PATCH', { enabled: false });
      expect((await data(preview)).status()).toBe(200);
      await manager.call(app + '/runtime', 'POST', {}, 403);
      await manager.call(app + '/runtime', 'POST', {
        token: new URL(queued.url, server.baseURL).hash.slice('#preview='.length)
      });
      await manager.call(app + '/preview', 'POST', { snapshotId });
      await a.call(app + '/preview', 'POST', { snapshotId }, 404);
      await manager.call(app + '/preferences', 'PATCH', { enabled: null });
      const run = await manager.call(app + '/runtime', 'POST', {});
      const body = { snapshotId, expectedPublishedSnapshotId: snapshotId };
      await a.call(app + '/unpublish', 'POST', body, 404);
      await manager.call(
        app + '/unpublish',
        'POST',
        { ...body, expectedPublishedSnapshotId: randomUUID() },
        409
      );
      expect((await data(shared)).status()).toBe(200);
      expect(await manager.call(app + '/unpublish', 'POST', body)).toMatchObject({
        draftSnapshotId: snapshotId,
        publishedSnapshotId: null
      });
      await a.call(app, 'GET', undefined, 404);
      await manager.call(publishedSource, 'GET', undefined, 404);
      expect((await data(shared)).status()).toBe(403);
      expect((await data(run)).status()).toBe(403);
      expect((await data(preview)).status()).toBe(200);
      await manager.call(app + '/publish', 'POST', {
        snapshotId,
        expectedPublishedSnapshotId: null
      });
      await open(grant.id, 403);
      expect((await data(run)).status()).toBe(403);
      const again = await a.call(app + '/runtime', 'POST', {});
      expect(await (await data(again)).json()).toMatchObject({
        exists: true,
        value: 'private data'
      });
    });
    await test.step('logout retires web tickets and leases, not independently shared access', async () => {
      const author = await user('retiring-author', 'MEMBER', child);
      const personal = await author.call(root + '?creationId=' + randomUUID(), 'POST', pack);
      const path = root + '/' + personal.appId;
      const snapshotId = personal.draftSnapshotId;
      await author.call(path + '/publish', 'POST', {
        snapshotId,
        expectedPublishedSnapshotId: null
      });
      const ticket = async () =>
        new URL(
          (await author.call(path + '/preview', 'POST', { snapshotId })).url,
          server.baseURL
        ).hash.slice('#preview='.length);
      const issued = await ticket();
      const preview = await author.call(path + '/runtime', 'POST', { token: await ticket() });
      const published = await author.call(path + '/runtime', 'POST', {});
      const grant = await author.call(path + '/shares', 'POST', {
        snapshotId,
        publicAccess: true,
        days: 1
      });
      const shared = await author.call(path + '/runtime', 'POST', { shareId: grant.id });
      await author.call('/api/auth/logout', 'POST', {}, 204);
      expect((await data(preview)).status()).toBe(403);
      expect((await data(published)).status()).toBe(403);
      expect((await guest.post(path + '/runtime', { data: { token: issued } })).status()).toBe(403);
      expect((await data(shared)).status()).toBe(200);
      // Leave the share idle for the entire suspension: no request may trigger lazy eviction.
      const connect = async (run: typeof shared) => {
        const socket = new WebSocket(
          server.baseURL.replace(/^http/, 'ws') +
            '/api/experimental/app-runtime/' +
            run.runtimeId +
            '/live',
          { origin: server.baseURL }
        );
        await once(socket, 'open');
        const hello = once(socket, 'message');
        socket.send(run.credential);
        expect(JSON.parse(String((await hello)[0]))).toMatchObject({ type: 'resync' });
        return socket;
      };
      const peerRun = await b.call(app + '/runtime', 'POST', {});
      const idle = await connect(shared),
        peer = await connect(peerRun);
      try {
        const url = '/api/enterprise/users/' + author.id + '/status';
        const closed = once(idle, 'close', { signal: AbortSignal.timeout(5000) });
        await admin(url, 'PATCH', { enabled: false }, 204);
        await admin(url, 'PATCH', { enabled: true }, 204);
        expect((await closed)[0]).toBe(4003);
        expect((await data(shared)).status()).toBe(403);
        const reopened = await guest.post(path + '/runtime', { data: { shareId: grant.id } });
        expect(reopened.status()).toBe(200);
        expect((await data(await reopened.json())).status()).toBe(200);
        expect(peer.readyState).toBe(WebSocket.OPEN);
        expect((await data(peerRun)).status()).toBe(200);
      } finally {
        idle.terminate();
        peer.terminate();
      }
    });
    await test.step('demotion denies existing previews and outstanding tickets without deleting the app', async () => {
      const ticket = async () =>
        new URL(
          (await manager.call(app + '/preview', 'POST', { snapshotId, surface: 'standalone' })).url,
          server.baseURL
        ).hash.slice('#preview='.length);
      const direct = await admin(
        grants,
        'POST',
        { ...subject, targetType: 'USER', targetUserId: manager.id },
        201
      );
      const published = await manager.call(app + '/runtime', 'POST', {});
      const priorPreview = await manager.call(app + '/runtime', 'POST', { token: await ticket() });
      const priorTicket = await ticket();
      const roleChange = (role: string) =>
        admin('/api/enterprise/users/' + manager.id + '/membership', 'PATCH', {
          role,
          organizationId: parent
        });
      await roleChange('MEMBER');
      expect(await manager.call(app)).toMatchObject({ canManage: false });
      expect((await data(published)).status()).toBe(200);
      await roleChange('ORG_ADMIN');
      expect((await data(priorPreview)).status()).toBe(403);
      await manager.call(app + '/runtime', 'POST', { token: priorTicket }, 403);
      await admin(grants + '/' + direct.id, 'DELETE', undefined, 204);
      const live = await manager.call(app + '/runtime', 'POST', { token: await ticket() });
      const token = await ticket();
      await admin('/api/enterprise/users/' + manager.id + '/membership', 'PATCH', {
        role: 'MEMBER',
        organizationId: parent
      });
      expect((await data(live)).status()).toBe(403);
      expect(await manager.call(app + '/runtime', 'POST', { token }, 403)).toMatchObject({
        error: { code: 'APP_PREVIEW_INVALID' }
      });
      await manager.call(app, 'GET', undefined, 404);
      expect(await b.call(app)).toMatchObject({
        canManage: false,
        publishedSnapshotId: snapshotId
      });
      await admin(app, 'DELETE', undefined, 204);
      await b.call(app, 'GET', undefined, 404);
    });
  } finally {
    try {
      await reset?.();
    } finally {
      await Promise.all(clients.map((c) => c.dispose()));
      await server.close();
    }
  }
});
