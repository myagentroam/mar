import assert from 'node:assert/strict';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// Real MCP definition and binding over the managed Cua runtime. The Windows
// journey covers the additional Runner/SDK layers. The caller owns the display.
const config = JSON.parse(await readFile(process.argv[2], 'utf8'));
const load = (file) => import(pathToFileURL(join(config.nodeDist, file)).href);
const { MarComputerUseProvider } = await load('runner/mar-agent/computer-use.js');
const sharp = createRequire(join(config.nodeDist, 'computer-use/cua-adapter.js'))('sharp');

const { CuaDriverAdapter } = await load('computer-use/cua-adapter.js');
const provider = new MarComputerUseProvider(() => true, {
  createAdapter: () => new CuaDriverAdapter({ runtimeDirectory: config.runtime })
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
let lateWindow;
for (let i = 0; !lateWindow && i < 30; i++) {
  const list = await cua.listWindows({});
  lateWindow = (list.windows ?? list).find((w) => w.title === 'mar-cua-late-window');
  if (!lateWindow) await cua.sleep(100);
}
if (!lateWindow) throw new Error('Late window did not map while AI CONTROL was active');
// More than four captures are saved; display chooses only the requested pair.
await mar.screenshot();
await mar.screenshot();
await mar.screenshot();
await mar.screenshot();
const window = await app.getState({ include_screenshot: true, full_output: true });
const desktop = await mar.screenshot();
const desktopFile = await mar.save(desktop);
await mar.display(window);
await mar.display(desktop);
const screen = await cua.call('get_desktop_state', {metadata_only: 'display'});
const before = await cua.call('get_desktop_state', {metadata_only: 'pointer'});
// Physically click through the visible indicator's bottom edge onto the X11 root.
await cua.call('click', {scope:'desktop', x:11, y:desktop.screenshot_height - 2});
const goal = { x: 700, y: 240 };
await cua.call('click', { ...goal, scope: 'desktop', button: 'none' });
await cua.sleep(250);
const after = await cua.call('get_desktop_state', {metadata_only: 'pointer'});
console.log('cursor', before.x, before.y, '->', after.x, after.y);
return {
  desktopFile,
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
let capturePaths = [];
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
  assert.equal(data.script?.ok, true, result.content);
  assert.equal(data.script.indicatorWarning, undefined, result.content);
  assert.equal(data.script.captureWarning, undefined, result.content);
  const saved = data.script.savedImages;
  assert.equal(saved.length, 6);
  assert.match(result.content, /savedImages=/u);
  capturePaths = saved.map(({ path }) => path);
  assert.equal(data.script.value.desktopFile, saved[5].path);
  for (const [index, { path, id, mimeType }] of saved.entries()) {
    assert.equal(id, index + 1);
    assert.equal(mimeType, 'image/png');
    assert.equal((await readFile(path)).subarray(1, 4).toString('ascii'), 'PNG');
  }
  for (const [index, image] of result.images.entries())
    assert(
      Buffer.from(image.dataBase64, 'base64').equals(await readFile(saved[4 + index].path)),
      `Saved PNG differs from attachment ${index}`
    );

  // Copy the Node-local file to the fixture workspace and embed it in a document.
  const docs = join(config.output, 'docs');
  await mkdir(docs);
  const screenshot = join(docs, 'desktop.png');
  await copyFile(data.script.value.desktopFile, screenshot);
  await writeFile(join(docs, 'readme.md'), '![Desktop capture](desktop.png)\n');
  // Both the top edge and the badge must remain visible over the late window.
  const { data: rgb, info } = await sharp(await readFile(screenshot))
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  for (const [x, y] of [
    [1, 1],
    [11, 11]
  ]) {
    const offset = (y * info.width + x) * info.channels;
    assert.deepEqual(
      [...rgb.subarray(offset, offset + 3)],
      [255, 128, 0],
      'AI CONTROL was not visible'
    );
  }

  async function exec(code) {
    return binding.call({ name: 'mcp__mar_computer__exec', arguments: { code } }, signal);
  }
  const automatic = await exec('return 42;');
  assert.equal(automatic.data.script?.ok, true, automatic.content);
  assert.equal(automatic.data.script.value, 42);
  assert.equal(automatic.data.script.savedImages.length, 1);
  assert.equal(automatic.images?.length, 1);
  assert.deepEqual([automatic.images[0].width, automatic.images[0].height], [1024, 768]);
  capturePaths.push(automatic.data.script.savedImages[0].path);
  const defaultImages = await exec('for (let i = 0; i < 5; i++) await mar.screenshot();');
  assert.equal(defaultImages.data.script?.ok, true, defaultImages.content);
  assert.equal(defaultImages.data.script.savedImages.length, 5);
  assert.equal(defaultImages.images?.length, 4);
  capturePaths.push(...defaultImages.data.script.savedImages.map(({ path }) => path));
  const failure = await exec('throw new Error("fixture failure");');
  assert.equal(failure.data.script?.ok, false, failure.content);
  assert.equal(failure.images, undefined);
  assert.equal(failure.data.script.savedImages, undefined);
  const partial = await exec('await mar.screenshot(); throw new Error("fixture failure");');
  assert.equal(partial.data.script?.ok, false, partial.content);
  assert.equal(partial.images?.length, 1);
  assert.equal(partial.data.script.savedImages.length, 1);
  capturePaths.push(partial.data.script.savedImages[0].path);
  const refused = await exec(`const shot = await mar.screenshot();
    await cua.call('get_window_state', {screenshot_out_file: await mar.save(shot)});`);
  assert.equal(refused.data.script?.ok, false, refused.content);
  assert.equal(refused.data.script.error.code, 'invalid_args');
  capturePaths.push(refused.data.script.savedImages[0].path);
  const caught = await exec(`let error;
    try {
      await cua.call('get_window_state', {screenshot_out_file: 'unused.png'});
    } catch (e) {
      error = {name: e.name, code: e.code, op: e.op};
    }
    await mar.display(await mar.screenshot());
    return error;`);
  assert.equal(caught.data.script?.ok, true, caught.content);
  assert.deepEqual(caught.data.script.value, {
    name: 'CuaError',
    code: 'invalid_args',
    op: 'get_window_state'
  });
  assert.match(caught.content, /get_window_state failed:/);
  assert.equal(caught.images?.length, 1);
  capturePaths.push(caught.data.script.savedImages[0].path);
  report = {
    status: data.status,
    outcome: data.outcome,
    completed: data.completed,
    value: data.script?.value ?? null,
    error: data.script?.error ?? null,
    calls: (data.script?.calls ?? []).map((row) => `${row.call}:${row.op}:${row.ok}`),
    console: data.script?.console ?? [],
    savedCount: saved.length,
    indicatorVisible: true,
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
  const encoded = await binding.call(
    {
      name: 'mcp__mar_computer__exec',
      arguments: {
        code: `const app = await cua.getApp({title: 'mar-cua-linux-fixture'});
          await app.getState({include_screenshot: true});
          return await app.getState({include_screenshot: true, include_accessibility_tree: false, max_image_dimension: 180});`
      }
    },
    signal
  );
  assert.equal(encoded.data.script?.ok, true, encoded.content);
  const frame = encoded.data.script.value;
  assert.deepEqual(
    encoded.images.map(({ mimeType }) => mimeType),
    ['image/png', 'image/png']
  );
  const image = encoded.images[1];
  const png = Buffer.from(image.dataBase64, 'base64');
  assert.equal(png.readUInt32BE(0), 0x89504e47);
  assert.ok(encoded.images[0].width > image.width);
  assert.ok(image.width > 0 && image.height > 0);
  assert.deepEqual([image.width, image.height], [frame.screenshot_width, frame.screenshot_height]);
  assert.deepEqual([image.width, image.height], [180, 65]);
  const timedOut = await binding.call(
    {
      name: 'mcp__mar_computer__exec',
      arguments: {
        code: "await cua.call('get_desktop_state', {metadata_only: 'pointer'}); await cua.sleep(1500);",
        timeoutMs: 500
      }
    },
    signal
  );
  assert.equal(timedOut.data.outcome, 'OUTCOME_UNKNOWN', timedOut.content);
  assert.equal(timedOut.data.script?.error?.kind, 'timeout', timedOut.content);
  assert.equal(timedOut.data.script.calls[0]?.op, 'get_desktop_state', timedOut.content);
  assert.equal(timedOut.images, undefined);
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
  // Check after detach, before disposing the still-warm Driver.
  for (const path of capturePaths) await assert.rejects(readFile(path), { code: 'ENOENT' });
  await provider.dispose();
}
await writeFile(join(config.output, 'report.json'), JSON.stringify(report, null, 2), {
  flag: 'wx'
});
console.log('LINUX_JOURNEY_OK');
