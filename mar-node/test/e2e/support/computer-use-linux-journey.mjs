import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// Real MCP definition and binding over the managed Cua runtime. The Windows
// journey covers the additional Runner/SDK layers. The caller owns the display.
const config = JSON.parse(await readFile(process.argv[2], 'utf8'));
const load = (file) => import(pathToFileURL(join(config.nodeDist, file)).href);
const { MarComputerUseProvider } = await load('runner/mar-agent/computer-use.js');

const provider = new MarComputerUseProvider({
  enabled: true,
  runtimeDirectory: config.runtime,
  runtimeVersion: config.runtimeVersion
});
const binding = await provider.bind({
  runId: 'linux-e2e',
  sessionId: 'linux-e2e',
  mode: 'run',
  enabled: true,
  modelSupportsImages: true
});
assert(binding, 'no Computer Use binding');

const code = `
const list = await cua.listWindows({});
const windows = list.windows ? list.windows : list;
const target = windows.find((w) => String(w.title ?? '').includes('mar-cua-linux-fixture'));
if (!target) throw new Error('fixture window not found: ' + windows.map((w) => w.title).join(','));
const app = await cua.getApp({ pid: target.pid, windowId: target.window_id });
// This first PNG must be dropped; the two subsequent PNGs stay in capture order.
await mar.screenshot();
const window = await app.getState({ include_screenshot: true, full_output: true });
const desktop = await mar.screenshot();
const screen = await cua.call('get_screen_size', {});
const before = await cua.call('get_cursor_position', {});
const goal = { x: 700, y: 240 };
await cua.call('move_cursor', { ...goal, scope: 'desktop' });
await cua.sleep(250);
const after = await cua.call('get_cursor_position', {});
console.log('cursor', before.x, before.y, '->', after.x, after.y);
return {
  window: {
    title: target.title,
    width: window.screenshot_width ?? window.window_bounds?.width ?? 0,
    height: window.screenshot_height ?? window.window_bounds?.height ?? 0
  },
  desktop: { width: desktop.screenshot_width, height: desktop.screenshot_height },
  screen: { width: screen.width, height: screen.height },
  before: { x: before.x, y: before.y },
  after: { x: after.x, y: after.y },
  target: goal
};
`;

let report;
try {
  const signal = new AbortController().signal;
  const started = await binding.call(
    {
      name: 'mcp__mar_computer__exec',
      arguments: { code, timeoutMs: 20_000, yieldMs: 0 }
    },
    signal
  );
  assert.equal(started.data.status, 'RUNNING');
  const result = await binding.call(
    {
      name: 'mcp__mar_computer__wait',
      arguments: { taskId: started.data.taskId, yieldMs: 25_000 }
    },
    signal
  );
  const data = result.data;
  report = {
    status: data.status,
    outcome: data.outcome,
    completed: data.completed,
    value: data.script?.value ?? null,
    error: data.script?.error ?? null,
    calls: (data.script?.calls ?? []).map((row) => `${row.call}:${row.op}:${row.ok}`),
    console: data.script?.console ?? [],
    images: (result.images ?? []).map((image) => {
      const bytes = Buffer.from(image.dataBase64, 'base64');
      return {
        mime: image.mimeType,
        bytes: bytes.length,
        magic: bytes.subarray(1, 4).toString('ascii'),
        width: image.width,
        height: image.height
      };
    })
  };
  const zoomed = await binding.call(
    {
      name: 'mcp__mar_computer__exec',
      arguments: {
        code: `const app = await cua.getApp({title: 'mar-cua-linux-fixture'});
          await app.getState({include_screenshot: true});
          return await app.zoom([10, 10, 80, 80]);`
      }
    },
    signal
  );
  assert.equal(zoomed.data.script?.ok, true, zoomed.content);
  const zoom = zoomed.data.script.value;
  assert.deepEqual(
    zoomed.images.map(({ mimeType }) => mimeType),
    ['image/png', 'image/jpeg']
  );
  const image = zoomed.images[1];
  const jpeg = Buffer.from(image.dataBase64, 'base64');
  assert.equal(jpeg.readUInt16BE(0), 0xffd8);
  assert.ok(image.width > 0 && image.height > 0);
  assert.deepEqual([image.width, image.height], [zoom.width, zoom.height]);
  const timedOut = await binding.call(
    {
      name: 'mcp__mar_computer__exec',
      arguments: {
        code: "await cua.call('get_cursor_position', {}); await cua.sleep(1500);",
        timeoutMs: 500
      }
    },
    signal
  );
  assert.equal(timedOut.data.outcome, 'OUTCOME_UNKNOWN', timedOut.content);
  assert.equal(timedOut.data.script?.error?.kind, 'timeout', timedOut.content);
  assert.equal(timedOut.data.script.calls[0]?.op, 'get_cursor_position', timedOut.content);
  report.timeout = timedOut.data;

  // An idle MCP Run does not block the binding used by the CLI, even after a timeout.
  const remote = await provider.bindRemote('remote:linux-e2e', signal);
  assert(remote, 'no remote Computer Use binding');
  const next = await remote.call(
    { code: 'return await mar.screenshot();', timeoutMs: 20_000 },
    signal
  );
  assert.equal(next.status, 'COMPLETED');
  assert.equal(next.script?.ok, true, next.message);
  assert.equal(next.images?.[0]?.mimeType, 'image/png');
  report.remoteScreenshot = true;
} finally {
  await binding.close();
  await provider.dispose();
}
await writeFile(join(config.output, 'report.json'), JSON.stringify(report, null, 2), {
  flag: 'wx'
});
console.log('LINUX_JOURNEY_OK');
