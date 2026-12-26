// One warm embedded SDK session. Time dispatch through receipt, including
// MAR's native capture writes but excluding validation and fixture cleanup.
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { computerRuntimeTarget } from '../../../../scripts/computer-runtime-packages.mjs';
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  await sampleBlock(...process.argv.slice(2));
}

export async function sampleBlock(root, selector, path) {
  assert(process.env.MAR_CUA_BENCHMARK && dirname(path) === process.env.MAR_CUA_BENCHMARK);
  if (process.platform === 'linux') {
    assert(
      process.env.DISPLAY && process.env.DISPLAY === process.env.MAR_CUA_XVFB,
      'Expected the test Xvfb display'
    );
  } else assert.equal(process.env.MAR_TEST_DESKTOP_EXCLUSIVE, '1');
  const windowSpec = JSON.stringify(JSON.parse(selector));
  const target = computerRuntimeTarget(process.platform, process.arch);
  const { CuaDriver } = await import(pathToFileURL(join(root, target.entry)).href);
  const driver = CuaDriver.create({ embedded: true });
  const cases = {
    desktop: 'return await mar.screenshot();',
    window: `const app=await cua.getApp(${windowSpec});return await app.getState({include_screenshot:true,include_accessibility_tree:false});`,
    auto: 'return (await cua.listWindows({})).length;',
    batch: 'await mar.screenshot();await mar.screenshot();return await mar.screenshot();',
    scaled: null
  };
  // Only the Linux test owns an empty, fixed root area. Other platforms
  // validate targeted input via their fixture, never an arbitrary screen point.
  if (process.platform === 'linux')
    cases.click = "await mar.screenshot();await cua.call('click',{scope:'desktop',x:800,y:700});";
  // A tree-only read also includes the script's automatic final observation.
  else
    cases.treeAndAuto = `const app=await cua.getApp(${windowSpec});
  const state=await app.getState({include_screenshot:false,include_accessibility_tree:true,tree_format:'elements',full_output:true});
  if(!state.elements?.length)throw new Error('No accessible fixture elements');return state.elements.length;`;
  const samples = {};
  let screen;
  try {
    for (let i = 0; i < 24; i++)
      for (const [name, script] of Object.entries(cases)) {
        const dir = await mkdtemp(join(dirname(path), 'frames-'));
        try {
          const args = JSON.stringify(
            script
              ? { script, timeout_ms: 10000, mar_capture_directory: dir }
              : { max_image_dimension: 640 }
          );
          const start = performance.now();
          const result = await driver.callTool(script ? 'run_script' : 'get_desktop_state', args);
          const ms = performance.now() - start;
          if (result.isError) {
            const error = JSON.parse(result.structuredJson || '{}')?.error;
            const safe = (value) =>
              typeof value === 'string' && /^[a-zA-Z_0-9-]{1,64}$/u.test(value) ? value : 'unknown';
            // Restrict diagnostics to the synthetic, pinned AppKit target.
            const reason =
              process.platform === 'darwin' && name === 'window' && error?.op === 'get_window_state'
                ? String(error.message ?? '')
                    .split('\n')[0]
                    .slice(0, 200)
                    .replace(/[^a-zA-Z0-9 ()_:.-]/gu, ' ')
                : '';
            throw new Error(
              `${name} sample ${i} (${Math.round(ms)} ms): ${safe(error?.op)} ${safe(error?.kind)} ${safe(error?.code ?? result.errorCode)} ${reason}`
            );
          }
          const data = script ? JSON.parse(result.structuredJson) : undefined;
          if (script) {
            assert.equal(data.ok, true, `${name}: script failed`);
            assert.equal(data.saved_images.length, result.images.length);
          }
          assert.equal(result.images.length, name === 'batch' ? 3 : 1, name);
          for (const frame of result.images) {
            const bytes = Buffer.from(frame.dataBase64, 'base64');
            assert.equal(bytes.readUInt32BE(0), 0x89504e47, name);
            const size = [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
            assert(Math.min(...size) > 0);
            if (name === 'window' || name === 'desktop') {
              // Missing window images trigger a final desktop capture. Count it
              // only if the requested read itself owns the attached frame.
              assert.equal(data.value?.mar_capture_id, 1, `${name}: missing explicit capture`);
              assert.equal(data.saved_images[0].id, data.value.mar_capture_id);
              assert.deepEqual(size, [data.value.screenshot_width, data.value.screenshot_height]);
            }
            if (name === 'desktop') {
              screen ??= size;
              assert.deepEqual(size, screen);
            }
            if (name === 'scaled') assert(Math.max(...size) <= 640);
          }
          if (i >= 4) (samples[name] ??= []).push(ms);
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      }
    await writeFile(path, JSON.stringify({ screen, samples }));
  } finally {
    try {
      await driver.shutdown();
    } finally {
      driver.uniffiDestroy();
    }
  }
}
