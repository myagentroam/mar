import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile, writeFile, mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { benchmarkDesktop } from './support/computer-use-benchmark.mjs';
import { computerRuntimeTarget } from '../../../scripts/computer-runtime-packages.mjs';

const {
  MAR_TEST_COMPUTER_USE_RUNTIME: runtime,
  MAR_TEST_ARTIFACT_DIR: output,
  MAR_TEST_NODE_DIST: dist
} = process.env;
const enabled =
  process.platform === 'darwin' &&
  process.env.MAR_TEST_DESKTOP_EXCLUSIVE === '1' &&
  Boolean(runtime);
test(
  'managed Computer Use: macOS window capture, JPEG projection and button delivery',
  { skip: !enabled, timeout: 360000 },
  async () => {
    const { entry } = computerRuntimeTarget(process.platform, process.arch);
    const { CuaDriver } = await import(pathToFileURL(join(runtime, entry)).href);
    const driver = CuaDriver.create({ embedded: true });
    try {
      const result = await driver.callTool('check_permissions', '{"prompt":false}');
      assert.equal(result.isError, false);
      const { accessibility, screen_recording } = JSON.parse(result.structuredJson);
      assert.equal(typeof accessibility, 'boolean');
      assert.equal(typeof screen_recording, 'boolean');
      await writeFile(
        join(output, 'permissions.json'),
        JSON.stringify({ accessibility, screen_recording })
      );
      assert(
        accessibility && screen_recording,
        'BLOCKED: macOS requires Accessibility and Screen Recording on the test runner'
      );
    } finally {
      try {
        await driver.shutdown();
      } finally {
        driver.uniffiDestroy();
      }
    }
    const { CuaDriverAdapter } = await import(
      pathToFileURL(join(dist, 'computer-use/cua-adapter.js')).href
    );
    const fixture = join(output, 'fixture');
    execFileSync(
      'xcrun',
      [
        'swiftc',
        join(import.meta.dirname, 'support/computer-use-macos-fixture.swift'),
        '-o',
        fixture
      ],
      { timeout: 60000 }
    );
    const title = `mar-cua-${randomUUID()}`;
    const child = spawn(fixture, [title], { stdio: ['ignore', 'pipe', 'inherit'] });
    const closed = once(child, 'close');
    void closed.catch(() => {});
    const lines = createInterface({ input: child.stdout });
    const adapter = new CuaDriverAdapter({ runtimeDirectory: runtime });
    try {
      const next = () => once(lines, 'line', { signal: AbortSignal.timeout(30000) });
      assert.deepEqual(await next(), ['ready']);
      const clicked = next();
      void clicked.catch(() => {});
      const { report, images } = await adapter.runScript({
        signal: AbortSignal.timeout(30000),
        timeoutMs: 20000,
        createCaptureDirectory: () => mkdtemp(join(output, 'captures-')),
        code: `
    const list=await cua.listWindows({pid:${child.pid}});
    const row=(list.windows??list).find(w=>w.pid===${child.pid} && w.title===${JSON.stringify(title)});
    if(!row)throw new Error('The AppKit fixture was not visible');
    const app=await cua.getApp({pid:row.pid,windowId:row.window_id});
    const desktop=await mar.screenshot();
    const frame=await app.getState({include_screenshot:true,include_accessibility_tree:false,screenshot_format:'jpeg'});
    await mar.display(frame);await mar.display(desktop);
    const file=await mar.save(frame);
    await app.click([Math.floor(frame.screenshot_width/2), Math.floor(frame.screenshot_height/2)]);
    return [file,frame.screenshot_width,frame.screenshot_height,row.window_id];`
      });
      assert.equal(report.ok, true, report.error?.code);
      assert.deepEqual(await clicked, ['clicked']);
      assert.deepEqual(
        images.map((i) => i.mimeType),
        ['image/jpeg', 'image/png']
      );
      assert.deepEqual(report.value.slice(1, 3), [images[0].width, images[0].height]);
      assert.equal(report.savedImages.length, 2);
      assert.equal(report.value[0], report.savedImages[1].path);
      assert(
        (await readFile(report.value[0])).equals(Buffer.from(images[0].dataBase64, 'base64')),
        'Saved window JPEG differs from the attachment'
      );
      await adapter.close();
      const windowId = report.value[3];
      assert(Number.isSafeInteger(windowId) && windowId > 0);
      await benchmarkDesktop({ pid: child.pid, windowId });
    } finally {
      lines.close();
      child.kill('SIGKILL');
      await Promise.all([closed, adapter.close()]);
    }
  }
);
