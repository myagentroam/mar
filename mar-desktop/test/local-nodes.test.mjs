import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createManager } from '../src/main/local-node/manager.ts';
import { canRetry } from '../src/local-node.ts';
const input = {
  name: 'PC',
  server: 'https://one/',
  roots: ['D:\\Projects'],
  auto: true,
  admin: false
};
const org = { id: 12, name: 'QA', parentOrganizationId: null };
const context = {
  userId: 3,
  username: 'Sam',
  serverVersion: '0.20.10',
  managementWritable: true
};
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'mar-local-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const tasks = new Map(),
    events = [];
  const host = {
    context: async () => context,
    token: async () => 'private-token',
    online: async () => true,
    remove: async () => {},
    published: async (server) => selected([server], server),
    prepare: async () => {},
    settings: async () => ({ restarted: false }),
    task: async (row, op, token) => {
      events.push(op);
      if (op === 'start') {
        if (!tasks.has(row.id)) assert.equal(token, 'private-token');
        tasks.set(row.id, { running: true, nodeId: row.id });
      }
      if (op === 'remove') tasks.delete(row.id);
      return tasks.get(row.id) ?? { running: false };
    },
    changed: () => {},
    root
  };
  return { host, events, tasks, manager: createManager(host) };
}
test('installation reports each settled result once and never replays it on restore', async (t) => {
  const { host, manager } = await fixture(t);
  const results = [];
  host.completed = (...args) => results.push(args);
  await manager.install(input);
  await manager.idle();
  host.prepare = async () => {
    throw Error('offline');
  };
  await manager.install({ ...input, name: 'Other PC' });
  await manager.idle();
  await createManager(host).restore();
  assert.deepEqual(results, [
    [input.server, true],
    [input.server, false]
  ]);
});
test('only fixed-path installations are restored, without touching old manifests or tasks', async (t) => {
  const { host, manager, events } = await fixture(t);
  const current = await manager.install(input);
  const old = await manager.install({ ...input, admin: true });
  const legacy = await manager.install(input);
  await manager.idle();
  for (const id of [old, legacy]) {
    const file = join(host.root, id, 'instance.json');
    const row = JSON.parse(await readFile(file, 'utf8'));
    row.layout = id === old ? 'programData' : undefined;
    await writeFile(file, JSON.stringify(row));
  }
  events.length = 0;
  const next = createManager(host);
  await next.restore();
  assert.deepEqual(
    next.list().map((r) => r.id),
    [current]
  );
  assert.deepEqual(events, ['status']);
  for (const id of [old, legacy])
    assert.equal(JSON.parse(await readFile(join(host.root, id, 'instance.json'), 'utf8')).id, id);
});
test('run level follows task status, survives restart and never requests a fresh identity', async (t) => {
  const { manager, host, tasks } = await fixture(t);
  const id = await manager.install(input);
  await manager.idle();
  host.context = host.prepare = host.token = async () => assert.fail('local setting only');
  host.settings = async (row, patch) => {
    assert.equal(row.id, id);
    assert.equal(row.admin, !patch.admin);
    tasks.set(id, { running: true, nodeId: id, admin: patch.admin });
    return { restarted: true };
  };
  await manager.configure(id, { admin: true });
  const next = createManager(host);
  await next.restore();
  assert.equal(next.list()[0].admin, true);
  await next.configure(id, { admin: false });
  assert.equal(next.list()[0].admin, false);
  host.settings = async () => ({ restarted: false });
  await assert.rejects(next.configure(id, { admin: true }), /SETTINGS_UNCONFIRMED/);
  await assert.rejects(next.configure(id, { admin: 'true' }), /INVALID_SELECTION/);
  tasks.set(id, { running: false, nodeId: id, admin: true });
  await next.refresh();
  assert.equal(next.list()[0].admin, true);
  host.settings = async () => {
    throw Error('UAC_CANCELLED');
  };
  await assert.rejects(next.configure(id, { admin: false }), /UAC_CANCELLED/);
  assert.equal(next.list()[0].admin, true);
});
test('discover all local instances independently of active server; remove one without contacting its server', async (t) => {
  const { host, manager, tasks } = await fixture(t);
  const id = await manager.install(input);
  await manager.install({ ...input, server: 'https://two/', admin: true });
  await manager.idle();
  const restored = createManager(host);
  await restored.restore();
  assert.equal(restored.list().length, 2);
  assert.equal(tasks.size, 2);
  assert.ok(!JSON.stringify(restored.list()).includes('private-token'));
  assert.ok(
    !(await readFile(join(host.root, id, 'instance.json'), 'utf8')).includes('private-token')
  );
  host.context = async () => {
    throw Error('offline');
  };
  await restored.action(id, 'remove');
  assert.equal(restored.list().length, 1);
  assert.equal(tasks.size, 1);
  assert.equal(restored.list()[0].server, 'https://two/');
  await assert.rejects(restored.action('../other', 'remove'));
});
test('unconfirmed connection resumes from registered identity, not a new token', async (t) => {
  const { host, manager, tasks, events } = await fixture(t);
  let confirmations = 0;
  host.online = async () => {
    confirmations++;
    return false;
  };
  const id = await manager.install(input);
  await manager.idle();
  assert.equal(manager.list()[0].stage, 'failed');
  assert.equal(manager.list()[0].issue, 'connect');
  assert.equal(manager.list()[0].manageable, true);
  assert.equal(manager.list()[0].connectionConfirmedAt, undefined);
  const restored = createManager(host);
  await restored.restore();
  assert.equal(restored.list()[0].stage, 'failed');
  assert.equal(restored.list()[0].issue, 'connect');
  assert.equal(restored.list()[0].manageable, true);
  assert.equal(confirmations, 1);
  const file = join(host.root, id, 'instance.json');
  assert.equal(JSON.parse(await readFile(file, 'utf8')).connectionConfirmedAt, undefined);
  assert.equal(JSON.parse(await readFile(file, 'utf8')).manageable, undefined);
  tasks.set(id, { running: false, nodeId: id });
  host.token = async () => assert.fail('duplicate registration');
  host.published = async () => assert.fail('connection retry must not resolve a package');
  host.prepare = async () => assert.fail('connection retry must not modify the installation');
  host.online = async () => {
    confirmations++;
    return true;
  };
  await restored.action(id, 'retry');
  await restored.idle();
  assert.equal(restored.list()[0].stage, 'ready');
  assert.equal(restored.list()[0].manageable, true);
  assert.ok(restored.list()[0].connectionConfirmedAt);
  assert.equal(confirmations, 2);
  assert.equal(events.filter((event) => event === 'start').length, 2);
  assert.equal(JSON.parse(await readFile(file, 'utf8')).manageable, undefined);
});
for (const stage of ['register', 'connect']) {
  test(`interrupted ${stage} resumes a registration written after the last save`, async (t) => {
    const { manager, host, tasks } = await fixture(t);
    const id = await manager.install(input);
    await manager.idle();
    const file = join(host.root, id, 'instance.json');
    const row = JSON.parse(await readFile(file, 'utf8'));
    // Older manifests have neither an explicit retry intent nor the Node's final identity.
    delete row.connectionPending;
    delete row.connectionConfirmedAt;
    delete row.nodeId;
    await writeFile(file, JSON.stringify({ ...row, stage }));
    tasks.set(id, { running: false, nodeId: id });
    const next = createManager(host);
    await next.restore();
    assert.equal(next.list()[0].stage, 'paused');
    host.published = async () => assert.fail('unexpected package lookup');
    host.token = async () => assert.fail('duplicate registration');
    await next.action(id, 'retry');
    await next.idle();
    assert.equal(next.list()[0].stage, 'ready');
    assert.equal(next.list()[0].nodeId, id);
  });
}
test('a lost start response preserves connection intent before online confirmation', async (t) => {
  const { manager, host, tasks } = await fixture(t);
  const task = host.task;
  host.task = async (...args) => {
    if (args[1] !== 'start') return task(...args);
    const [row] = args;
    tasks.set(row.id, { running: false, nodeId: row.id });
    throw Error('START_RESPONSE_LOST');
  };
  const id = await manager.install(input);
  await manager.idle();
  assert.equal(manager.list()[0].issue, 'register');
  assert.equal(manager.list()[0].connectionPending, true);
  host.task = task;
  host.published = async () => assert.fail('unexpected package lookup');
  await manager.action(id, 'retry');
  await manager.idle();
  assert.equal(manager.list()[0].stage, 'ready');
});
test('connection retry does not start an intact but server-incompatible installation', async (t) => {
  const { host, manager, tasks } = await fixture(t);
  let confirmations = 0,
    starts = 0;
  host.online = async () => {
    confirmations++;
    return false;
  };
  const id = await manager.install(input);
  await manager.idle();
  assert.equal(manager.list()[0].issue, 'connect');
  host.online = async () => assert.fail('incompatible node must not connect');
  host.context = async () => ({ ...context, userId: 3, serverVersion: '0.20.9', username: 'Sam' });
  tasks.set(id, { running: false, nodeId: id });
  const task = host.task;
  host.task = async (...args) => {
    if (args[1] === 'start') starts++;
    assert.notEqual(args[1], 'start', 'incompatible node must not start');
    return task(...args);
  };
  host.published = async () => assert.fail('connection retry must not resolve a package');
  host.prepare = async () => assert.fail('connection retry must not modify the installation');
  await manager.action(id, 'retry');
  await manager.idle();
  assert.equal(manager.list()[0].stage, 'failed');
  assert.equal(manager.list()[0].issue, 'incompatible');
  assert.equal(manager.list()[0].manageable, true);
  assert.equal(manager.list()[0].connectionConfirmedAt, undefined);
  assert.equal(confirmations, 1);
  assert.equal(starts, 0);
});
test('connection retry remains connection-only after a transient preflight failure', async (t) => {
  const { host, manager, tasks, events } = await fixture(t);
  let onlineCalls = 0,
    packageLookups = 0,
    prepares = 0;
  host.online = async () => {
    onlineCalls++;
    return false;
  };
  const id = await manager.install(input);
  await manager.idle();
  assert.equal(manager.list()[0].issue, 'connect');
  const registeredId = manager.list()[0].nodeId;
  tasks.set(id, { running: false, nodeId: registeredId });
  host.context = async () => {
    throw Error('OFFLINE');
  };
  await manager.action(id, 'retry');
  await manager.idle();
  assert.equal(manager.list()[0].stage, 'failed');
  assert.equal(manager.list()[0].issue, 'check');
  const restored = createManager(host);
  await restored.restore();
  assert.equal(restored.list()[0].connectionPending, true);
  host.context = async () => ({ ...context, userId: 3, serverVersion: '0.20.11', username: 'Sam' });
  host.published = async () => {
    packageLookups++;
    return '0.20.11';
  };
  host.prepare = async () => {
    prepares++;
  };
  host.token = async () => assert.fail('connection retry must not register again');
  host.online = async () => {
    onlineCalls++;
    return true;
  };
  await restored.action(id, 'retry');
  await restored.idle();
  assert.equal(restored.list()[0].stage, 'ready');
  assert.equal(restored.list()[0].nodeId, registeredId);
  assert.equal(restored.list()[0].version, '0.20.10');
  assert.equal(restored.list()[0].connectionPending, false);
  assert.equal(packageLookups, 0);
  assert.equal(prepares, 0);
  assert.equal(onlineCalls, 2);
  assert.equal(events.filter((event) => event === 'start').length, 2);
});
for (const event of ['late registration', 'failed repair stop']) {
  test(`connection retry keeps the installed version after ${event}`, async (t) => {
    const { manager, host, tasks } = await fixture(t);
    host.online = async () => false;
    const id = await manager.install(input);
    await manager.idle();
    const restored = createManager(host);
    if (event === 'late registration') {
      const file = join(host.root, id, 'instance.json');
      const row = JSON.parse(await readFile(file, 'utf8'));
      delete row.nodeId;
      await writeFile(file, JSON.stringify(row));
      tasks.set(id, { running: true, pending: true });
      await restored.restore();
      assert.equal(restored.list()[0].nodeId, undefined);
    } else {
      const task = host.task;
      host.task = async (...args) => {
        if (args[1] === 'stop') throw Error('STOP_FAILED');
        return task(...args);
      };
      await manager.action(id, 'repair');
      await manager.idle();
      assert.equal(manager.list()[0].stage, 'failed');
      await restored.restore();
    }
    tasks.set(id, { running: false, nodeId: id });
    host.context = async () => ({
      ...context,
      userId: 3,
      serverVersion: '0.20.11',
      username: 'Sam'
    });
    host.published = async () => assert.fail('unexpected package lookup');
    host.online = async () => true;
    await restored.action(id, 'retry');
    await restored.idle();
    assert.equal(restored.list()[0].stage, 'ready');
    assert.equal(restored.list()[0].version, '0.20.10');
    assert.equal(restored.list()[0].nodeId, id);
  });
}
test('repair preflight failure does not hide a pending connection retry', async (t) => {
  const { manager, host, tasks } = await fixture(t);
  host.online = async () => false;
  const id = await manager.install(input);
  await manager.idle();
  tasks.set(id, { running: false, nodeId: id });
  host.published = async () => {
    throw Error('REGISTRY_UNAVAILABLE');
  };
  await manager.action(id, 'repair');
  await manager.idle();
  const restored = createManager(host);
  await restored.restore();
  const [row] = restored.list();
  assert.equal(row.issue, 'repairUnavailable');
  assert.ok(canRetry(row));
  assert.equal(canRetry({ ...row, issue: 'missing' }), false);
  assert.equal(canRetry({ ...row, issue: 'incompatible' }), false);
  host.online = async () => true;
  await restored.action(id, 'retry');
  await restored.idle();
  assert.equal(restored.list()[0].stage, 'ready');
});
test('cancel during environment preparation leaves other queued jobs intact', async (t) => {
  const { host, manager } = await fixture(t);
  let resume;
  const block = new Promise((r) => (resume = r));
  host.prepare = async () => block;
  const first = await manager.install(input);
  await manager.install({ ...input, name: 'next' });
  await manager.action(first, 'cancel');
  resume();
  await manager.idle();
  assert.equal(manager.list().length, 1);
  assert.equal(manager.list()[0].name, 'next');
});
test('login change does not transfer installation to a different identity', async (t) => {
  const { host, manager, events } = await fixture(t);
  let actor = context;
  const calls = [];
  const session = {
    async fetch(url) {
      calls.push(new URL(url).pathname);
      if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'csrf' });
      return Response.json(actor);
    }
  };
  const remote = registration(() => ({ address: input.server, session }));
  host.context = remote.context;
  host.token = remote.token;
  host.prepare = async () => {
    actor = { ...context, userId: 8, username: 'Other' };
  };
  await manager.install(input);
  await manager.idle();
  assert.equal(manager.list()[0].stage, 'failed');
  assert.equal(manager.list()[0].issue, 'account');
  assert.ok(!calls.includes('/api/node-registration-tokens'));
  assert.ok(!events.includes('start'));
  assert.equal((await readdir(host.root)).length, 1);
});
import { selected, published } from '../src/main/local-node/runtime.ts';
import { registration } from '../src/main/local-node/server.ts';
test('select the latest published stable version at or below the server, never a different major', () => {
  assert.equal(
    selected(['0.20.13', '0.20.9', '0.20.10', '0.20.11', '0.20.12-beta', '0.9.8'], '0.20.12'),
    '0.20.11'
  );
  assert.equal(selected(['0.20.10'], '0.20.10'), '0.20.10');
  assert.equal(selected(['0.20.11', '0.20.12', '0.20.13'], '0.20.12'), '0.20.12');
  assert.throws(() => selected(['1.0.0', '0.20.9', '0.16.9'], '0.20.10'), /NO_COMPATIBLE_VERSION/);
  assert.throws(() => selected(['0.20.10'], '0.20.11-beta'), /NO_COMPATIBLE_VERSION/);
});
test('an old server cannot bootstrap a Desktop node even if a newer package exists', async (t) => {
  const { manager, host, events } = await fixture(t);
  host.context = async () => ({ ...context, userId: 3, username: 'Sam', serverVersion: '0.20.9' });
  host.published = published;
  host.prepare = async () => assert.fail('runtime download');
  await manager.install(input);
  await manager.idle();
  assert.equal(manager.list()[0].issue, 'incompatible');
  assert.ok(!events.includes('start'));
});
async function legacy(t) {
  const { manager, host, tasks, events } = await fixture(t);
  const id = await manager.install(input);
  await manager.idle();
  const file = join(host.root, id, 'instance.json');
  const previous = JSON.parse(await readFile(file, 'utf8'));
  previous.version = '0.20.9';
  await writeFile(file, JSON.stringify(previous));
  const restored = createManager(host);
  await restored.restore();
  events.length = 0;
  const task = host.task;
  host.task = async (row, op, ...args) => {
    if (op === 'stop') tasks.set(id, { running: false, nodeId: id });
    return task(row, op, ...args);
  };
  host.token = async () => assert.fail('must retain registration');
  return { restored, id, host, events, file, tasks };
}
test('repair resolves the current server ceiling before stopping and preserves registration', async (t) => {
  const { restored, id, host, events, file } = await legacy(t);
  host.published = async (server) => {
    events.push('resolve');
    return selected(['0.20.9', '0.20.10', '0.20.11'], server);
  };
  host.prepare = async (row, _s, _p, repair) => {
    assert.equal(row.version, '0.20.10');
    assert.equal(repair, true);
    events.push('install');
  };
  await restored.action(id, 'repair');
  await restored.idle();
  assert.deepEqual(
    events.filter((e) => e !== 'status'),
    ['resolve', 'stop', 'install', 'start']
  );
  const saved = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(saved.stage, 'ready');
  assert.equal(saved.nodeId, id);
  assert.equal(saved.version, '0.20.10');
  assert.deepEqual(saved.roots, input.roots);
});
test('restore preserves a failed task result while exposing its intact managed node', async (t) => {
  const { host, tasks, id } = await legacy(t);
  const file = join(host.root, id, 'instance.json');
  const old = JSON.parse(await readFile(file, 'utf8'));
  old.stage = 'failed';
  old.issue = 'incompatible';
  old.running = false;
  await writeFile(file, JSON.stringify(old));
  tasks.set(id, { running: false, nodeId: id });
  const restored = createManager(host);
  await restored.restore();
  assert.equal(restored.list()[0].stage, 'failed');
  assert.equal(restored.list()[0].running, false);
  assert.equal(restored.list()[0].issue, 'incompatible');
  assert.equal(restored.list()[0].manageable, true);
  host.published = async () => assert.fail('restored node starts without package resolution');
  await restored.action(id, 'start');
  assert.equal(restored.list()[0].running, true);
});
test('restore leaves a failed node unavailable when its installed entrypoint is missing', async (t) => {
  const { host, tasks, id } = await legacy(t);
  const file = join(host.root, id, 'instance.json');
  const old = JSON.parse(await readFile(file, 'utf8'));
  old.stage = 'failed';
  old.running = false;
  await writeFile(file, JSON.stringify(old));
  tasks.set(id, { running: false, nodeId: id, missing: true });
  const restored = createManager(host);
  await restored.restore();
  assert.equal(restored.list()[0].stage, 'failed');
  assert.equal(restored.list()[0].issue, 'missing');
});
test('a failed repair preflight preserves the task failure and installed-node controls', async (t) => {
  const { restored, id, host, events, file } = await legacy(t);
  const confirmedAt = restored.list()[0].connectionConfirmedAt;
  host.published = async () => selected(['0.20.9'], '0.20.10');
  await restored.action(id, 'repair');
  await restored.idle();
  assert.equal(restored.list()[0].stage, 'failed');
  assert.equal(restored.list()[0].running, true);
  assert.equal(restored.list()[0].issue, 'incompatible');
  assert.equal(restored.list()[0].manageable, true);
  assert.equal(restored.list()[0].connectionConfirmedAt, confirmedAt);
  assert.ok(!events.includes('stop'));
  await restored.action(id, 'stop');
  assert.equal(restored.list()[0].stage, 'failed');
  const next = createManager(host);
  await next.restore();
  assert.equal(next.list()[0].stage, 'failed');
  assert.equal(next.list()[0].issue, 'incompatible');
  assert.equal(next.list()[0].running, false);
  assert.equal(next.list()[0].manageable, true);
  assert.equal(next.list()[0].connectionConfirmedAt, confirmedAt);
  host.published = async () => assert.fail('normal start must not require an upgrade package');
  await next.action(id, 'start');
  assert.equal(next.list()[0].stage, 'failed');
  assert.equal(next.list()[0].running, true);
  assert.equal(events.filter((op) => op === 'start').length, 1);
  assert.equal(JSON.parse(await readFile(file, 'utf8')).nodeId, id);
});
test('a registry preflight failure leaves the existing node available', async (t) => {
  const { restored, id, host, events } = await legacy(t);
  host.published = async () => {
    throw Error('REGISTRY_UNAVAILABLE');
  };
  await restored.action(id, 'repair');
  await restored.idle();
  assert.equal(restored.list()[0].stage, 'failed');
  assert.equal(restored.list()[0].running, true);
  assert.equal(restored.list()[0].issue, 'repairUnavailable');
  assert.equal(canRetry(restored.list()[0]), false);
  assert.equal(restored.list()[0].manageable, true);
  assert.ok(!events.includes('stop'));
  await restored.action(id, 'stop');
  assert.equal(restored.list()[0].stage, 'failed');
  await restored.action(id, 'start');
  assert.equal(restored.list()[0].running, true);
  assert.equal(restored.list()[0].stage, 'failed');
});
test('failed package installation retains the old manifest version and retries against the live server', async (t) => {
  const { restored, id, host, file } = await legacy(t);
  host.prepare = async () => {
    throw Error('INSTALL_FAILED');
  };
  await restored.action(id, 'repair');
  await restored.idle();
  assert.equal(JSON.parse(await readFile(file, 'utf8')).version, '0.20.9');
  host.prepare = async () => {};
  host.context = async () => ({ ...context, userId: 3, username: 'Sam', serverVersion: '0.20.11' });
  await restored.action(id, 'retry');
  await restored.idle();
  assert.equal(restored.list()[0].stage, 'ready');
  assert.equal(restored.list()[0].version, '0.20.11');
});
test('registration never sends session data to another server or follows redirects', async () => {
  const requests = [];
  const session = {
    fetch: async (url, init) => {
      requests.push({ url, init });
      if (url.endsWith('workbench-capabilities'))
        return Response.json({ serverVersion: context.serverVersion });
      return Response.json(
        url.endsWith('/me')
          ? { userId: 7, username: 'Sam' }
          : url.endsWith('/csrf')
            ? { csrfToken: 'csrf' }
            : { token: 'once' }
      );
    }
  };
  const api = registration(() => ({ address: 'https://one/console', session }));
  await assert.rejects(api.token({ ...input, server: 'https://other/', userId: 7 }));
  assert.equal(requests.length, 0);
  await assert.rejects(
    api.token({ ...input, userId: 8, version: context.serverVersion }),
    /ACCOUNT_CHANGED/
  );
  assert.ok(!requests.some((r) => r.url.endsWith('registration-tokens')));
  assert.equal(await api.token({ ...input, userId: 7, version: context.serverVersion }), 'once');
  assert.equal(requests.at(-1).init.headers['x-csrf-token'], 'csrf');
  assert.ok(requests.every((x) => x.init.redirect === 'error'));
});
test('a stopped registered instance can never be cleaned up as a cancelled new install', async (t) => {
  const { manager, tasks } = await fixture(t);
  const id = await manager.install(input);
  await manager.idle();
  await manager.action(id, 'retry');
  await assert.rejects(manager.action(id, 'cancel'));
  await manager.idle();
  assert.ok(tasks.has(id));
});
test('refresh and resume preserve identity even if the registration response was lost', async (t) => {
  const { manager, host, tasks } = await fixture(t);
  const id = await manager.install(input);
  await manager.idle();
  const other = createManager(host);
  await other.restore();
  await other.refresh();
  assert.equal(other.list()[0].nodeId, id);
  assert.equal(other.list()[0].running, true);
  host.online = async () => false;
  host.token = async () => assert.fail('issued another token');
  await other.action(id, 'repair');
  await other.idle();
  assert.ok(tasks.has(id));
  assert.equal(other.list()[0].stage, 'failed');
});
test('do not lose a remote registration when local task removal fails', async (t) => {
  const { manager, host } = await fixture(t);
  const id = await manager.install(input);
  await manager.idle();
  let deleted = false;
  host.remove = async () => {
    deleted = true;
  };
  host.task = async () => {
    throw Error('UAC cancelled');
  };
  await assert.rejects(manager.action(id, 'remove', false, true));
  assert.equal(deleted, false);
  assert.equal(manager.list().length, 1);
});
test('a bodyless DELETE does not declare an empty JSON document', async () => {
  let actual;
  const session = {
    fetch: async (url, init) => {
      if (init.method === 'DELETE') {
        actual = init;
        return new Response(null, { status: 204 });
      }
      return Response.json(
        url.endsWith('/me') ? { userId: 7, username: 'Sam' } : { csrfToken: 'test' }
      );
    }
  };
  const api = registration(() => ({ address: 'https://one/console', session }));
  await api.remove({ ...input, userId: 7, nodeId: 'n1' });
  assert.equal(actual.headers['content-type'], undefined);
});
test('explicit retry replaces only a still pending registration after stopping the old attempt', async (t) => {
  const { host, manager } = await fixture(t);
  const operations = [];
  let issued = 0;
  host.token = async () => {
    operations.push('grant');
    return 'grant-' + ++issued;
  };
  let started = 0;
  let running = false;
  let registered = false;
  host.task = async (r, op, token) => {
    if (op === 'start') {
      operations.push(token);
      started++;
      running = true;
      registered = started === 2;
    }
    if (op === 'stop') {
      operations.push('stop');
      running = false;
    }
    return { running, nodeId: registered ? r.id : undefined, pending: started > 0 && !registered };
  };
  host.online = async () => registered;
  const id = await manager.install(input);
  await manager.idle();
  assert.equal(manager.list()[0].stage, 'failed');
  assert.deepEqual(operations, ['grant', 'grant-1']);
  await manager.action(id, 'retry');
  await manager.idle();
  assert.equal(manager.list()[0].stage, 'ready');
  assert.deepEqual(operations, ['grant', 'grant-1', 'stop', 'grant', 'grant-2']);
});
test('cancelling a queued admin job removes only the manifest, without waiting for another installation or requesting UAC', async (t) => {
  const { manager, host, events } = await fixture(t);
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  host.prepare = async () => {
    started.resolve();
    await gate.promise;
  };
  await manager.install(input);
  await started.promise;
  const queued = await manager.install({ ...input, admin: true });
  try {
    await manager.action(queued, 'cancel');
    assert.equal(manager.list().length, 1);
    assert.equal(events.includes('remove'), false);
  } finally {
    gate.resolve();
    await manager.idle();
  }
});
test('a refresh finishing after stop cannot resurrect stale running state', async (t) => {
  const { manager, host } = await fixture(t);
  const id = await manager.install(input);
  await manager.idle();
  const deferred = Promise.withResolvers();
  let first = true;
  host.task = async (_row, op) => {
    if (first && op === 'status') {
      first = false;
      return deferred.promise;
    }
    return { running: false, nodeId: id };
  };
  const refreshing = manager.refresh();
  await manager.action(id, 'stop');
  deferred.resolve({ running: true, nodeId: id });
  await refreshing;
  assert.equal(manager.list()[0].running, false);
});
test('an online observation for a different signed-in user is not registration confirmation', async () => {
  const session = {
    fetch: async (url) =>
      Response.json(
        url.endsWith('/me')
          ? { userId: 8, username: 'Other' }
          : { nodes: [{ id: 'abc', connected: true }] }
      )
  };
  const api = registration(() => ({ address: 'https://one/', session }));
  await assert.rejects(
    api.online({ ...input, userId: 7 }, async () => 'abc'),
    /ACCOUNT_CHANGED/
  );
});
test('a failed restart reports actual stop rather than leaving stale running feedback', async (t) => {
  const { manager, host } = await fixture(t);
  const id = await manager.install(input);
  await manager.idle();
  host.task = async (_r, op) => {
    if (op === 'start') throw Error('UAC_CANCELLED');
    return { running: false, nodeId: id };
  };
  await assert.rejects(manager.action(id, 'restart'));
  assert.equal(manager.list()[0].running, false);
});
test('edit registration roots and login option offline without rebuilding or changing identity', async (t) => {
  const { manager, host, tasks, events } = await fixture(t);
  const id = await manager.install(input);
  await manager.idle();
  host.context = async () => assert.fail('no server request');
  host.settings = async (r, patch) => {
    assert.equal(r.id, id);
    assert.equal(r.server, input.server);
    assert.equal(r.admin, false);
    assert.equal(r.nodeId, id);
    assert.deepEqual(Object.keys(patch).sort(), ['admin', 'auto', 'roots']);
    tasks.set(id, { running: false, nodeId: id, ...patch });
    return { restarted: false };
  };
  tasks.set(id, { running: false, nodeId: id });
  events.length = 0;
  await manager.configure(id, {
    roots: ['C:\\Local', 'c:\\local\\', 'D:\\Work'],
    auto: false,
    admin: true,
    server: 'https://other/'
  });
  const next = createManager(host);
  await next.restore();
  const [r] = next.list();
  assert.equal(r.running, false);
  assert.equal(r.admin, true);
  assert.equal(r.auto, false);
  assert.deepEqual(r.roots, ['C:\\Local', 'D:\\Work']);
  assert.ok(!events.includes('start'));
  await assert.rejects(next.configure(id, { roots: [], auto: true }));
  await assert.rejects(next.configure(id, { roots: ['..\\folder'], auto: true }));
});
test('a privilege edit cannot report success if the requested restart did not hold', async (t) => {
  const { manager, host, tasks } = await fixture(t);
  const id = await manager.install(input);
  await manager.idle();
  host.settings = async () => {
    tasks.set(id, { nodeId: id, running: false, admin: true });
    return { restarted: true };
  };
  await assert.rejects(manager.configure(id, { admin: true }), /SETTINGS_UNCONFIRMED/);
  assert.equal(manager.list()[0].running, false);
  assert.equal(manager.list()[0].admin, true);
});
test('start and restart reject a launcher that exited before task readback', async (t) => {
  const { manager, host } = await fixture(t);
  const id = await manager.install(input);
  await manager.idle();
  host.task = async (_, op) => ({ nodeId: id, running: op === 'start' });
  for (const op of ['start', 'restart']) {
    await assert.rejects(manager.action(id, op), /START_UNCONFIRMED/);
    assert.equal(manager.list()[0].running, false);
  }
});
test('a denied edit leaves local settings unchanged and refresh reads authoritative roots', async (t) => {
  const { host, manager, tasks } = await fixture(t);
  const id = await manager.install(input);
  await manager.idle();
  host.settings = async () => {
    throw Error('UAC denied');
  };
  await assert.rejects(manager.configure(id, { roots: ['C:\\New'], auto: false }), /UAC denied/);
  assert.deepEqual(manager.list()[0].roots, input.roots);
  tasks.set(id, { nodeId: id, running: true, roots: ['C:\\Changed'], auto: true });
  await manager.refresh();
  assert.deepEqual(manager.list()[0].roots, ['C:\\Changed']);
});
test('cancelling a runtime download does not request privileged cleanup', async (t) => {
  const { host, manager, events } = await fixture(t);
  const started = Promise.withResolvers();
  host.prepare = async (_, signal, report) => {
    report('runtime');
    started.resolve();
    await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
  };
  const id = await manager.install({ ...input, admin: true });
  await started.promise;
  await manager.action(id, 'cancel');
  await manager.idle();
  assert.equal(manager.list().length, 0);
  assert.ok(!events.includes('remove'));
});
test('settings cannot report success if the authoritative config did not change', async (t) => {
  const { manager, tasks } = await fixture(t);
  const id = await manager.install(input);
  await manager.idle();
  tasks.set(id, { running: true, nodeId: id, roots: input.roots, auto: true });
  await assert.rejects(
    manager.configure(id, { roots: ['D:\\Other'], auto: true }),
    /SETTINGS_UNCONFIRMED/
  );
  assert.deepEqual(manager.list()[0].roots, input.roots);
});
test('a refresh never rebinds an installed instance to a different registration', async (t) => {
  const { manager, tasks } = await fixture(t);
  const id = await manager.install(input);
  await manager.idle();
  tasks.set(id, { nodeId: 'other', running: true, roots: ['C:\\Other'] });
  await manager.refresh();
  const [row] = manager.list();
  assert.equal(row.nodeId, id);
  assert.deepEqual(row.roots, input.roots);
  assert.equal(row.issue, 'unknown');
  tasks.set(id, { nodeId: id, running: true });
  await manager.refresh();
  assert.equal(row.issue, undefined);
});
test('an online node with a different id cannot confirm an existing registration', async (t) => {
  const { manager, host, tasks } = await fixture(t);
  let observation;
  const session = { fetch: async () => assert.fail('mismatched identity cannot reach the server') };
  const api = registration(() => ({ address: input.server, session }));
  host.online = async (row, registeredId) => {
    tasks.set(row.id, { nodeId: 'other', running: true });
    observation = api.online(row, registeredId);
    return observation;
  };
  const id = await manager.install(input);
  await manager.idle();
  await assert.rejects(observation, /IDENTITY_CHANGED/);
  assert.equal(manager.list()[0].nodeId, id);
  assert.equal(manager.list()[0].stage, 'failed');
});
test('editing one option preserves concurrent changes to the other option', async (t) => {
  const { manager, host, tasks } = await fixture(t);
  const id = await manager.install(input);
  await manager.idle();
  const live = { nodeId: id, running: true, auto: true, roots: ['C:\\Changed'] };
  tasks.set(id, live);
  const edits = [];
  host.settings = async (_, patch) => {
    edits.push(patch);
    Object.assign(live, patch);
    return { restarted: !!patch.roots };
  };
  await manager.configure(id, { auto: false });
  assert.deepEqual(manager.list()[0].roots, ['C:\\Changed']);
  live.auto = true;
  await manager.configure(id, { roots: ['D:\\New'] });
  assert.equal(manager.list()[0].auto, true);
  assert.deepEqual(edits, [{ auto: false }, { roots: ['D:\\New'] }]);
});
test('cannot adopt a config from another server even if the id matches', async (t) => {
  const { manager, tasks } = await fixture(t);
  const id = await manager.install(input);
  await manager.idle();
  tasks.set(id, { running: true, nodeId: id, server: 'https://other/', roots: ['C:\\Other'] });
  await manager.refresh();
  assert.equal(manager.list()[0].issue, 'unknown');
  assert.deepEqual(manager.list()[0].roots, input.roots);
});
test('remote removal checks the live registration before deleting either side', async (t) => {
  const { manager, host, tasks } = await fixture(t);
  const id = await manager.install(input);
  await manager.idle();
  let removed = false;
  host.remove = async () => {
    removed = true;
  };
  tasks.set(id, { running: false, nodeId: 'replacement' });
  await assert.rejects(manager.action(id, 'remove', false, true), /IDENTITY_CHANGED/);
  assert.ok(tasks.has(id));
  assert.equal(removed, false);
});
test('a missing scheduled task cannot confirm a saved login setting', async (t) => {
  const { manager, tasks } = await fixture(t);
  const id = await manager.install(input);
  await manager.idle();
  tasks.set(id, { running: false, nodeId: id, auto: false, missing: true });
  await assert.rejects(manager.configure(id, { auto: false }), /SETTINGS_UNCONFIRMED/);
});
test('Windows status before first registration has null config fields', async (t) => {
  const { manager, host } = await fixture(t);
  const task = host.task;
  let first = true;
  host.task = async (r, op, ...args) => {
    if (first && op === 'status') {
      first = false;
      return { running: false, server: null, nodeId: null, roots: null, missing: true };
    }
    return task(r, op, ...args);
  };
  await manager.install(input);
  await manager.idle();
  assert.equal(manager.list()[0].stage, 'ready');
});
test('cancellation after package writes removes the incomplete instance exactly once', async (t) => {
  const { host, manager, events } = await fixture(t);
  const started = Promise.withResolvers();
  host.prepare = async (_, signal, report, _repair, writing) => {
    report('package');
    writing();
    started.resolve();
    await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
  };
  const id = await manager.install({ ...input, admin: true });
  await started.promise;
  await manager.action(id, 'cancel');
  await manager.idle();
  assert.deepEqual(
    events.filter((op) => op === 'remove'),
    ['remove']
  );
  assert.equal(manager.list().length, 0);
});
test('cancelling an admin version lookup never requests elevated removal', async (t) => {
  const { host, manager, events } = await fixture(t);
  const started = Promise.withResolvers();
  host.prepare = async (_, signal, report) => {
    report('package');
    started.resolve();
    await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
  };
  const id = await manager.install({ ...input, admin: true });
  await started.promise;
  await manager.action(id, 'cancel');
  await manager.idle();
  assert.equal(manager.list().length, 0);
  assert.ok(!events.includes('remove'));
});
for (const change of ['account', 'server version']) {
  test(`repair leaves the original node running when the ${change} changes during version lookup`, async (t) => {
    const { restored, host, events, file, id } = await legacy(t);
    host.published = async () => {
      host.context = async () => ({
        userId: change === 'account' ? 5 : 3,
        username: 'Sam',
        serverVersion: change === 'account' ? '0.20.10' : '0.20.9'
      });
      return '0.20.10';
    };
    await restored.action(id, 'repair');
    await restored.idle();
    assert.ok(!events.includes('stop'));
    assert.equal(restored.list()[0].running, true);
    assert.equal(restored.list()[0].issue, change === 'account' ? 'account' : 'incompatible');
    assert.equal(JSON.parse(await readFile(file, 'utf8')).version, '0.20.9');
  });
}
test('registration completed during stop resumes without installing the selected package', async (t) => {
  const { manager, host } = await fixture(t);
  let running = false,
    registered = false;
  host.task = async (row, op, token) => {
    if (op === 'start') {
      if (registered) assert.equal(token, undefined);
      running = true;
    }
    if (op === 'stop') {
      running = false;
      registered = true;
    }
    return { running, pending: running && !registered, nodeId: registered ? row.id : undefined };
  };
  host.online = async () => registered;
  const id = await manager.install(input);
  await manager.idle();
  assert.equal(manager.list()[0].issue, 'connect');
  host.context = async () => ({ ...context, userId: 3, serverVersion: '0.20.11', username: 'Sam' });
  host.prepare = async () => assert.fail('registered during stop');
  await manager.action(id, 'retry');
  await manager.idle();
  const [row] = manager.list();
  assert.equal(row.stage, 'ready');
  assert.equal(row.nodeId, id);
  assert.equal(row.version, '0.20.10');
});
test('a pending node that completes registration during version lookup is not stopped by retry', async (t) => {
  const { manager, host, tasks, events } = await fixture(t);
  host.online = async () => false;
  const id = await manager.install(input);
  await manager.idle();
  const file = join(host.root, id, 'instance.json');
  const row = JSON.parse(await readFile(file, 'utf8'));
  delete row.nodeId;
  await writeFile(file, JSON.stringify(row));
  tasks.set(id, { running: true, pending: true });
  const next = createManager(host);
  await next.restore();
  events.length = 0;
  host.published = async () => {
    tasks.set(id, { running: true, nodeId: id });
    return '0.20.10';
  };
  host.online = async () => true;
  await next.action(id, 'retry');
  await next.idle();
  assert.deepEqual(
    events.filter((op) => op !== 'status'),
    []
  );
  assert.equal(next.list()[0].stage, 'ready');
});

test('installation history distinguishes lookup and package failures without logging raw errors', async (t) => {
  const { host, manager } = await fixture(t);
  host.published = async () => {
    throw Object.assign(Error('private-token'), { cause: { code: 'ETIMEDOUT' } });
  };
  const id = await manager.install(input);
  await manager.idle();
  assert.match(manager.list()[0].history.at(-1), /failed registry ETIMEDOUT/);
  host.published = async () => '0.20.10';
  host.prepare = async (_, signal, report) => {
    report('package');
    throw Object.assign(Error('private-token'), { code: 43001, stderr: 'private-token' });
  };
  await manager.action(id, 'retry');
  await manager.idle();
  const restored = createManager(host);
  await restored.restore();
  const history = restored.list()[0].history;
  assert.match(history.at(-1), /failed ffmpeg exit=1/);
  assert.match(history.join(' '), /@myagentroam\/node@0.20.10/);
  assert.doesNotMatch(history.join(' '), /private-token/);
});

import { failureDetail } from '../src/main/local-node/diagnostics.ts';
import { installationLog, nodeLabels } from '../src/node-labels.ts';
test('elevated installation retains child exit codes and localized guidance in copied logs', () => {
  for (const [code, step] of [
    [41001, 'npmInstall'],
    [42002, 'ptyBuild'],
    [43001, 'ffmpeg'],
    [44001, 'chromium'],
    [45003, 'mediaSetup']
  ]) {
    const detail = failureDetail('permission', { code }, undefined);
    assert.equal(detail, step + ' exit=' + (code % 1000));
    for (const labels of Object.values(nodeLabels)) {
      const line = installationLog('2026-12-27T15:12:19.413Z failed ' + detail, labels);
      assert.ok(line.includes(labels[step]));
      assert.ok(line.includes('[' + step + ']'));
    }
  }
  assert.equal(failureDetail('registry', { status: 503 }, undefined), 'registry HTTP=503');
  assert.equal(failureDetail('taskCheck', { code: 'private-token' }, undefined), 'taskCheck');
});

test('a fetch timeout is not reported as a Windows process exit', () => {
  assert.equal(
    failureDetail('registry', new DOMException('timeout', 'TimeoutError'), undefined),
    'registry TIMEOUT'
  );
});

test('registration checkpoint failures identify storage, not registration, and keep the original failure', async (t) => {
  for (const failPackage of [false, true]) {
    const { host, manager, events } = await fixture(t);
    host.prepare = async (row, signal, report) => {
      report('package');
      await mkdir(join(host.root, row.id, 'instance.tmp'));
      if (failPackage) throw Object.assign(Error('private-token'), { code: 41001 });
    };
    await manager.install(input);
    await manager.idle();
    const { history } = manager.list()[0];
    assert.match(history.at(-1), /failed saveState/);
    if (failPackage) assert.match(history.at(-2), /failed npmInstall exit=1/);
    else assert.match(history.at(-2), / register$/);
    assert.ok(!events.includes('start'));
  }
});

test('registration offers only the scoped organization tree and never falls back after a denied grant', async () => {
  const reads = [],
    grants = [];
  let denied = false;
  const session = {
    async fetch(url, init) {
      const path = new URL(url).pathname + new URL(url).search;
      reads.push(path);
      switch (path) {
        case '/api/auth/me':
          return Response.json({ userId: 3, username: 'Sam', managementWritable: true });
        case '/api/workbench-capabilities':
          return Response.json({ serverVersion: context.serverVersion });
        case '/api/organizations':
          return denied
            ? new Response(null, { status: 503 })
            : Response.json({
                organizations: [
                  { ...org, parentOrganizationId: 11 },
                  { id: 11, name: 'Team', parentOrganizationId: 9 }
                ]
              });
        case '/api/auth/csrf':
          return Response.json({ csrfToken: 'csrf' });
        case '/api/node-registration-tokens': {
          const grant = JSON.parse(init.body);
          assert.deepEqual(Object.keys(grant).sort(), ['displayName', 'ownership']);
          grants.push(grant.ownership);
          return denied ? new Response(null, { status: 403 }) : Response.json({ token: 'grant' });
        }
        default:
          throw Error('Unexpected request: ' + path);
      }
    }
  };
  const remote = registration(() => ({ address: input.server, session }));
  assert.deepEqual((await remote.owners(input.server)).organizations, [
    { value: 11, label: 'Team', children: [{ value: 12, label: 'QA', children: [] }] }
  ]);
  assert.deepEqual(reads.splice(0), ['/api/auth/me', '/api/organizations', '/api/auth/me']);
  assert.deepEqual(await remote.context(input.server), context);
  assert.deepEqual(reads.splice(0), ['/api/auth/me', '/api/workbench-capabilities']);
  const row = { ...input, userId: 3, version: context.serverVersion };
  await remote.token(row);
  await remote.token({ ...row, ownerOrganizationId: 12 });
  assert.deepEqual(reads, [
    '/api/workbench-capabilities',
    '/api/auth/csrf',
    '/api/auth/me',
    '/api/node-registration-tokens',
    '/api/workbench-capabilities',
    '/api/auth/csrf',
    '/api/auth/me',
    '/api/node-registration-tokens'
  ]);
  denied = true;
  assert.equal((await remote.owners(input.server)).unavailable, true);
  await assert.rejects(remote.token({ ...row, ownerOrganizationId: 11 }), { status: 403 });
  assert.deepEqual(grants, [
    { ownerType: 'PERSONAL', ownerUserId: 3 },
    { ownerType: 'ORGANIZATION', ownerOrganizationId: 12 },
    { ownerType: 'ORGANIZATION', ownerOrganizationId: 11 }
  ]);
});

test('the chosen organization survives a failed registration and restart without replacing the installing account', async (t) => {
  const { host, manager } = await fixture(t);
  const selection = { ...input, ownerOrganizationId: 12 };
  await assert.rejects(manager.install(selection, 99), /ACCOUNT_CHANGED/);
  await assert.rejects(
    manager.install({ ...input, ownerOrganizationId: 0 }, 3),
    /INVALID_SELECTION/
  );
  assert.equal(manager.list().length, 0);
  const seen = [];
  host.token = async (row) => {
    seen.push([row.userId, row.ownerOrganizationId]);
    if (seen.length === 1) throw Error('offline');
    return 'private-token';
  };
  const id = await manager.install(selection, 3);
  await manager.idle();
  assert.equal(manager.list()[0].issue, 'register');
  const restored = createManager(host);
  await restored.restore();
  await restored.action(id, 'retry');
  await restored.idle();
  assert.equal(restored.list()[0].stage, 'ready');
  assert.deepEqual(seen, [
    [3, 12],
    [3, 12]
  ]);
});

test('a delayed directory cannot cross an account or session change', async () => {
  for (const change of ['userId', 'role', 'organizationId', 'session']) {
    const user = {
      userId: 3,
      username: 'Sam',
      role: 'ORG_ADMIN',
      edition: 'ENTERPRISE',
      organizationId: 11
    };
    let session = {
      async fetch(url) {
        if (url.endsWith('auth/me')) return Response.json(user);
        if (change === 'session') session = { ...session };
        else user[change] = change === 'role' ? 'MEMBER' : 42;
        return Response.json({
          organizations: [{ id: 11, name: 'Team', parentOrganizationId: null }]
        });
      }
    };
    const remote = registration(() => ({ address: input.server, session }));
    await assert.rejects(remote.owners(input.server));
  }
});

test('a queued organization registration refreshes its actor and server version before download', async (t) => {
  for (const change of [{ userId: 8 }, { serverVersion: '0.20.9' }]) {
    const { manager, host } = await fixture(t);
    const block = Promise.withResolvers();
    const calls = [];
    host.prepare = async (row) => {
      calls.push(row.name);
      await block.promise;
    };
    await manager.install(input);
    const id = await manager.install({ ...input, name: 'queued', ownerOrganizationId: 12 }, 3);
    host.context = async () => ({ ...context, ...change });
    block.resolve();
    await manager.idle();
    assert.deepEqual(calls, ['PC']);
    assert.match(
      manager
        .list()
        .find((r) => r.id === id)
        .history.at(-1),
      change.userId ? /failed account/ : /failed incompatible/
    );
  }
});

test('frozen registration blocks new installs and retries before package lookup but not registered reconnects', async (t) => {
  const { manager, host } = await fixture(t);
  const account = host.context;
  const frozen = async () => ({ ...(await account()), managementWritable: false });
  host.context = frozen;
  await assert.rejects(manager.install(input, 3), /READ_ONLY/);
  assert.equal(manager.list().length, 0);
  host.context = account;
  host.online = async () => false;
  const registered = await manager.install(input);
  await manager.idle();
  host.token = async () => {
    throw Error('offline');
  };
  const pending = await manager.install({ ...input, ownerOrganizationId: org.id });
  await manager.idle();
  assert.equal(manager.list().find((r) => r.id === pending).issue, 'register');
  host.context = frozen;
  host.online = async () => true;
  let lookups = 0;
  host.published = async () => {
    lookups++;
    return '0.20.10';
  };
  await manager.action(pending, 'retry');
  await manager.idle();
  await manager.action(registered, 'retry');
  await manager.idle();
  assert.equal(lookups, 0);
  assert.match(
    manager
      .list()
      .find((r) => r.id === pending)
      .history.at(-1),
    /failed readOnly/
  );
  assert.equal(manager.list().find((r) => r.id === registered).stage, 'ready');
});

test('a withdrawn organization is rejected at issuance; retry preserves it and repair needs no grant', async (t) => {
  const { host, manager, tasks } = await fixture(t);
  const task = host.task;
  host.task = async (row, op, token) => {
    if (op === 'stop') tasks.set(row.id, { running: false, nodeId: row.id });
    return task(row, op, token);
  };
  const grants = [];
  host.token = async (row) => {
    grants.push(row.ownerOrganizationId);
    if (grants.length === 1) throw Object.assign(Error('denied'), { status: 403 });
    return 'private-token';
  };
  const id = await manager.install({ ...input, ownerOrganizationId: 12 }, 3);
  await manager.idle();
  assert.match(manager.list()[0].history.at(-1), /failed registrationCheck HTTP=403/);
  assert.equal(tasks.size, 0);
  await manager.action(id, 'retry');
  await manager.idle();
  assert.equal(manager.list()[0].stage, 'ready');
  await manager.action(id, 'repair');
  await manager.idle();
  assert.equal(manager.list()[0].stage, 'ready');
  assert.deepEqual(grants, [12, 12]);
});
test('an organization lookup cannot complete on a different server in the same session', async () => {
  let address = input.server;
  const session = {
    async fetch() {
      address = 'https://two/';
      return Response.json({ organizations: [{ id: 12, name: 'QA' }] });
    }
  };
  const remote = registration(() => ({ address, session }));
  await assert.rejects(remote.owners(input.server), /WRONG_SERVER/);
});

test('an organization grant is used once; reconnect reuses the registered node without another grant', async (t) => {
  const { manager, host } = await fixture(t);
  const calls = [];
  host.context = async () => {
    calls.push('account');
    return context;
  };
  host.token = async () => {
    calls.push('grant');
    return 'private-token';
  };
  host.online = async () => false;
  const id = await manager.install({ ...input, ownerOrganizationId: 12 }, 3);
  await manager.idle();
  assert.deepEqual(calls, ['account', 'grant']);
  calls.length = 0;
  host.online = async () => true;
  await manager.action(id, 'retry');
  await manager.idle();
  assert.deepEqual(calls, ['account']);
  assert.equal(manager.list()[0].stage, 'ready');
});

test('a pending registration completed during account lookup resumes even after a freeze', async (t) => {
  for (const managementWritable of [true, false]) {
    const { manager, host, tasks, events } = await fixture(t);
    host.token = async () => {
      throw Error('LOST_RECEIPT');
    };
    const id = await manager.install({ ...input, ownerOrganizationId: 12 }, 3);
    await manager.idle();
    tasks.set(id, { running: true, pending: true });
    host.context = async () => {
      tasks.set(id, { running: true, nodeId: id });
      return { ...context, managementWritable };
    };
    events.length = 0;
    let lookups = 0;
    host.published = async () => {
      lookups++;
      return context.serverVersion;
    };
    await manager.action(id, 'retry');
    await manager.idle();
    assert.equal(manager.list()[0].stage, 'ready');
    assert.equal(lookups, 0);
    assert.ok(events.every((event) => event === 'status'));
  }
});

test('a registration grant returned after switching server or partition cannot start the node', async () => {
  for (const change of ['server', 'partition']) {
    const active = {
      address: input.server,
      session: {
        async fetch(url) {
          if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'csrf' });
          if (url.endsWith('/me') || url.endsWith('workbench-capabilities'))
            return Response.json(context);
          if (change === 'server') active.address = 'https://two/';
          else active.session = {};
          return Response.json({ token: 'once' });
        }
      }
    };
    const api = registration(() => active);
    await assert.rejects(
      api.token({ ...input, userId: 3, version: context.serverVersion }),
      change === 'server' ? /WRONG_SERVER/ : /SESSION_CHANGED/
    );
  }
});

test('an unprivileged directory is an empty choice, not a service outage', async () => {
  const session = {
    fetch: async (url) =>
      url.endsWith('/me')
        ? Response.json({ userId: 3, username: 'Sam' })
        : Response.json({ error: { code: 'RBAC_DENIED' } }, { status: 403 })
  };
  const api = registration(() => ({ address: input.server, session }));
  const options = await api.owners(input.server);
  assert.deepEqual(options.organizations, []);
  assert.ok(!options.unavailable);
});

test('an incompatible package cannot rotate CSRF or request a registration grant', async () => {
  const calls = [];
  const session = {
    async fetch(url) {
      calls.push(new URL(url).pathname);
      if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'csrf' });
      return Response.json(context);
    }
  };
  const remote = registration(() => ({ address: input.server, session }));
  await assert.rejects(
    remote.token({ ...input, userId: 3, version: '0.20.11' }),
    /NO_COMPATIBLE_VERSION/
  );
  assert.deepEqual(calls, ['/api/workbench-capabilities']);
});

test('a required password change or read-only session prevents a new grant after installation', async () => {
  for (const [change, reason] of [
    [{ mustChangePassword: true }, /LOGIN_REQUIRED/],
    [{ managementWritable: false }, /REGISTRATION_READ_ONLY/]
  ]) {
    const session = {
      async fetch(url) {
        if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'csrf' });
        if (url.endsWith('workbench-capabilities')) return Response.json(context);
        if (url.endsWith('/me')) return Response.json({ ...context, ...change });
        assert.fail('must not request a registration grant');
      }
    };
    const api = registration(() => ({ address: input.server, session }));
    await assert.rejects(
      api.token({ ...input, userId: 3, version: context.serverVersion }),
      reason
    );
  }
});

test(
  'Windows node locations follow known folders, not environment overrides',
  { skip: process.platform !== 'win32' },
  async () => {
    const { execFileSync } = await import('node:child_process');
    const { fileURLToPath } = await import('node:url');
    const script = fileURLToPath(new URL('../src/main/local-node/windows.ps1', import.meta.url));
    const source = await readFile(script, 'utf8');
    const args = ['-NoProfile', '-NonInteractive', '-Command', source];
    const powershell = join(
      process.env.SystemRoot,
      'System32',
      'WindowsPowerShell',
      'v1.0',
      'powershell.exe'
    );
    const expected = execFileSync(
      powershell,
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value;Join-Path ([Environment]::GetFolderPath(\'CommonApplicationData\')) ("MyAgentRoam-$sid\\Nodes")'
      ],
      { encoding: 'utf8', windowsHide: true }
    ).trim();
    for (const admin of [false, true]) {
      const output = execFileSync(powershell, args, {
        encoding: 'utf8',
        windowsHide: true,
        env: {
          ...process.env,
          ProgramFiles: 'C:\\other',
          LOCALAPPDATA: 'C:\\elsewhere',
          ProgramData: 'C:\\otherdata',
          MAR_DESKTOP_NODE_REQUEST: JSON.stringify({ op: 'locations', admin })
        }
      });
      const paths = JSON.parse(output);
      assert.equal(paths.base, expected);
      assert.ok(expected.endsWith('MyAgentRoam-' + paths.sid + '\\Nodes'));
    }
  }
);

test(
  'Windows settings preserve identity and sign-in, revert rejected elevation and keep stopped instances stopped',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const { execFileSync } = await import('node:child_process');
    const root = await mkdtemp(join(tmpdir(), 'mar-launch-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const { buildLauncher } = await import('../scripts/build-keys.mjs');
    buildLauncher(root);
    const launcher = join(root, 'node-launcher.exe');
    const image = await readFile(launcher);
    // PE optional header: Windows GUI subsystem, not a console application.
    assert.equal(image.readUInt16LE(image.readUInt32LE(0x3c) + 24 + 68), 2);
    execFileSync(launcher, [
      'Standard',
      'S-1-0-0',
      '00000000-0000-4000-8000-000000000001',
      'node-v24.24.0-win-x64'
    ]);
    const source = String.raw`$ErrorActionPreference='Stop'
$program=[IO.File]::ReadAllText((Resolve-Path 'src/main/local-node/windows.ps1'))
# Only run the production settings branch against this fixture's private config.
$tokens=$null
$errors=$null
$ast=[Management.Automation.Language.Parser]::ParseInput($program,[ref]$tokens,[ref]$errors)
if ($errors.Count) {throw $errors[0]}
foreach ($fn in $ast.FindAll({param($a) $a -is [Management.Automation.Language.FunctionDefinitionAst]},$false)) {
  . ([scriptblock]::Create($fn.Extent.Text))
}
$tools=$env:MAR_SETTINGS_TEST_ROOT
$dir=Join-Path $tools 'instance with spaces'
[void][IO.Directory]::CreateDirectory($dir)
$config=Join-Path $dir 'mar-node.json'
[IO.File]::WriteAllText($config,'{"nodeId":"node","serverUrl":"server","allowedRoots":["C:\\Work"]}')
$name='mock'
$identity=[Security.Principal.WindowsIdentity]::GetCurrent()
$sid=$identity.User.Value
$id=[guid]::NewGuid().ToString()
$system=[Environment]::GetFolderPath('System')
$ps=Join-Path $system 'WindowsPowerShell\v1.0\powershell.exe'
$oldAuto=$true
$oldAdmin=$false
$request=@{op='settings';server='server';nodeId='node';runtime='node-v24.24.0-win-x64';settings=@{admin=$true}}
$task=@{State='Ready'}
$changes=[Collections.Generic.List[string]]::new()
# Resolve registration through a private alias, ahead of the module's exported function.
Import-Module ScheduledTasks -ErrorAction Stop
function RecordRegistration($TaskName,$TaskPath,$Action,$Principal,$Trigger,$Settings,[switch]$Force) {
  if ($TaskName -ne 'mock' -or !$Force) {throw 'Bad task target'}
  if (!$Trigger -or $Principal.RunLevel -ne 'Limited') {throw 'Bad registration'}
  if (!$Action.Id) {throw "Missing action ID: $($Action.GetType().Name), expected $mode"}
  if ($Action.Execute -ne (Join-Path $dir 'node-launcher.exe') -or !(Test-Path -LiteralPath $Action.Execute)) {throw 'Bad launcher'}
  if ($Action.Arguments -cne "$($Action.Id) $sid $id $($request.runtime)") {throw 'Bad arguments'}
  if ($Action.WorkingDirectory -ne $system) {throw 'Bad working directory'}
  $changes.Add($Action.Id)
}
Set-Alias -Name Register-ScheduledTask -Value RecordRegistration -Scope Local -Option ReadOnly
function StopInstance { $changes.Add('stop') }
function StartInstance($elevate) { $changes.Add('start'); if($elevate){ throw 'Denied' } }
$operation=[scriptblock]::Create($program.Substring($program.IndexOf('switch ($request.op)')))
if ((& $operation | ConvertFrom-Json).restarted) {throw 'Unexpected restart'}
if (($changes -join ',') -ne 'RunAs') {throw "Unexpected stopped task operations ($($changes.Count)): [$($changes -join ',')]"}
$task.State='Running'
$changes.Clear()
$request.settings.roots=@('D:\New')
try { & $operation; throw 'Expected failure' } catch { if ($_.Exception.Message -ne 'Denied') {throw} }
if (($changes -join ',') -ne 'stop,RunAs,start,Standard,start') {throw "Bad rollback: [$($changes -join ',')]"}
if ((ReadInstanceConfig).allowedRoots[0] -ne 'C:\Work') {throw 'Bad config rollback'}
# Changing roots alone must also upgrade a legacy task on restart.
$changes.Clear()
$request.settings=@{roots=@('D:\New')}
if (!(& $operation | ConvertFrom-Json).restarted) {throw 'Missing restart'}
if (($changes -join ',') -ne 'stop,Standard,start') {throw 'Legacy action reused'}
# A missing bundled launcher must not prevent restarting the prior registered action.
$changes.Clear()
$request.settings=@{admin=$true;roots=@('D:\Other')}
$tools=Join-Path $dir 'absent'
try { & $operation; throw 'Expected copy failure' } catch { if ($_.Exception.Message -eq 'Expected copy failure') {throw} }
if (($changes -join ',') -ne 'stop,start') {throw 'Original task not restarted'}
if ((ReadInstanceConfig).allowedRoots[0] -ne 'D:\New') {throw 'Roots not restored'}
$request.op='start'
$changes.Clear()
foreach ($state in 'Running','Queued') {
  $task.State=$state
  try { & $operation; throw 'Expected failure' } catch { if ($_.Exception.Message -ne 'Node already starting or running') {throw} }
}
if ($changes.Count) {throw 'Interrupted existing task'}
# The final invocation intentionally threw. Report completion only after every assertion.
Write-Output 'settings-verified'
`;
    const result = execFileSync(
      join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      [
        '-NoProfile',
        '-NonInteractive',
        '-EncodedCommand',
        Buffer.from(source, 'utf16le').toString('base64')
      ],
      { windowsHide: true, env: { ...process.env, MAR_SETTINGS_TEST_ROOT: root } }
    );
    assert.equal(result.toString().trim(), 'settings-verified');
  }
);
