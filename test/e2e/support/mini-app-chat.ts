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
    data: zip([
      ['index.html', '<main>Test</main>'],
      ['app.json', JSON.stringify({ chat: true })]
    ])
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

/** Exercise the hosted CLI, not the fixture's own API client. The success marker must not
 * occur literally in the command echoed in model history. */
export function miniAppRoundTripCommand(delivery: string) {
  return `cd /workspace/scratch && python3 - <<'PY'
import json,subprocess,zipfile,uuid

def cli(*args, failure=None):
    p=subprocess.run(['marapp',*args],capture_output=True, text=True)
    result=json.loads(p.stdout)
    assert (p.returncode!=0)==bool(failure) and result.get('error')==failure, (args[0],result.get('error'))
    return result

assets={'index.html':b'<main>Chat delivery</main>','app.json':b'{"name":"Chat delivery"}','main.js':b'void 0','app.css':b'body{}','pixel.png':bytes.fromhex('89504e470d0a1a0a0000000d4948445200000001000000010804000000b51c0c020000000b4944415478da6364f80f00010501012718e3660000000049454e44ae426082')}
with zipfile.ZipFile('app.zip','w') as archive:
    for name,content in assets.items(): archive.writestr(name,content)
args=['upload','app.zip','--request-id','${delivery}']
created=cli(*args)
assert cli(*args)==created
app,base=created['appId'],created['snapshotId']
assert cli('info',app)['snapshotId']==base
assert cli('download',app,'-o','copy.zip','--snapshot',base)['snapshotId']==base
with zipfile.ZipFile('copy.zip') as copy:
    assert all(copy.read(name)==content for name,content in assets.items() if name!='app.json')
update=['upload','copy.zip','--app',app,'--base',base]
latest=cli(*update)['snapshotId']
assert cli(*update,failure='APP_CONFLICT')['details']['draftSnapshotId']==latest
assert cli('publish',app,'--snapshot',latest,'--published','null')['publishedSnapshotId']==latest
cli('callback',str(uuid.uuid4()),'--status','success',failure='APP_CALLBACK_INVALID')
print('MARAPP_'+'ROUNDTRIP_OK')
PY`;
}
