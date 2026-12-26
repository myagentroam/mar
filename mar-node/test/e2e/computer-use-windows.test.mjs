import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { benchmarkDesktop } from './support/computer-use-benchmark.mjs';
import { pathToFileURL } from 'node:url';

// Opt-in physical-desktop E2E. Never run alongside human desktop input.
//
// Required:
//   MAR_TEST_WINDOWS_DESKTOP_EXCLUSIVE=1
//   MAR_TEST_COMPUTER_USE_RUNTIME=<extracted managed runtime dir with manifest.json>
// Optional: MAR_TEST_COMPUTER_USE_RUNTIME_VERSION (defaults to the supplied manifest)
const enabled =
  process.platform === 'win32' && process.env.MAR_TEST_WINDOWS_DESKTOP_EXCLUSIVE === '1';

test(
  'managed Computer Use: popup selection, PNGs, Unicode, background click, cancellation',
  {
    skip: enabled ? false : 'Requires an exclusively allocated interactive Windows desktop.',
    timeout: 300_000
  },
  async () => {
    const runtime = process.env.MAR_TEST_COMPUTER_USE_RUNTIME;
    assert(
      runtime,
      'Set MAR_TEST_COMPUTER_USE_RUNTIME to the extracted managed runtime directory containing manifest.json.'
    );
    const nodeDist = resolve(
      process.env.MAR_TEST_NODE_DIST ?? join(import.meta.dirname, '../../dist')
    );
    const artifacts = process.env.MAR_TEST_ARTIFACT_DIR ?? process.env.TEMP ?? '/tmp';
    await mkdir(artifacts, { recursive: true });
    const output = await mkdtemp(join(artifacts, 'mar-cua-e2e-'));
    console.log(`Computer Use evidence: ${output}`);
    await mkdir(join(output, 'images'));
    const fixtureDir = join(output, 'fixture');
    await mkdir(fixtureDir);

    const fixture = spawn(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-STA',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        join(import.meta.dirname, 'support/computer-use-windows-fixture.ps1')
      ],
      {
        stdio: ['ignore', 'ignore', 'inherit'],
        env: { ...process.env, MAR_CU_FIXTURE_DIR: fixtureDir }
      }
    );
    const fixtureClosed = once(fixture, 'close');
    void fixtureClosed.catch(() => {});
    const fixtureLog = join(fixtureDir, 'fixture-events.log');
    const waitForLog = async (pattern, timeoutMs = 30_000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        try {
          const text = await readFile(fixtureLog, 'utf8');
          if (pattern.test(text)) return text;
        } catch (error) {
          if (error.code !== 'ENOENT' && error.code !== 'EBUSY') throw error;
        }
        if (fixture.exitCode !== null || fixture.signalCode !== null) break;
        await new Promise((done) => setTimeout(done, 100));
      }
      const events = (await readFile(fixtureLog, 'utf8').catch(() => ''))
        .split(/\r?\n/u)
        .filter((line) => / STARTUP | FORM_| POPUP_| TARGET_| FG /u.test(line))
        .slice(-10);
      throw new Error(
        `fixture log never matched ${pattern} (exit=${fixture.exitCode ?? fixture.signalCode ?? 'running'}): ${events.join('; ') || 'no fixture events'}`
      );
    };

    // Element tokens belong to the snapshot that produced them and a window must
    // have been read in this Driver session before coordinates inside it can be
    // clicked, so each action is preceded by a fresh read of the same window.
    const code = [
      'const list = await cua.listWindows();',
      'const rows = list.windows ? list.windows : list;',
      "const row = rows.find((w) => w.title === 'mar-cua-fixture');",
      "const sentinel = rows.find((w) => w.title === 'mar-cua-sentinel');",
      "if (!row || !sentinel) throw new Error('fixture windows missing: ' + rows.map((w) => w.title).join(', '));",
      'const app = await cua.getApp({ pid: row.pid, windowId: row.window_id });',
      'const target = { pid: row.pid, window_id: row.window_id };',
      'const read = async () => {',
      "  const tree = await app.getState({ include_screenshot: false, tree_format: 'elements', full_output: true });",
      '  return (tree.elements || []).map((e) => ({ role: e.role, label: e.label, token: e.element_token, value: e.value }));',
      '};',
      'await read();',
      "await cua.call('type_text', { ...target, text: 'MAR 中文 café 😀' });",
      'await cua.sleep(300);',
      'const typed = (await read()).find((e) => e.role === "Edit");',
      // Finish all target screenshots before putting the sentinel in front so acquisition cannot
      // move the foreground during the background-click measurement.
      'const windowShot = await app.getState({ include_screenshot: true, full_output: true });',
      'const desktopShot = await mar.screenshot();',
      'const savedDesktop = await mar.save(desktopShot);',
      'await mar.display(windowShot);',
      'await mar.display(desktopShot);',
      'const button = (await read()).find((e) => e.role === "Button" && e.label === "Increment");',
      // The fixture raises the sentinel in its handler. Cua foreground input
      // restores the previous foreground asynchronously and races the test.
      'const sentinelApp = await cua.getApp({ pid: sentinel.pid, windowId: sentinel.window_id });',
      "const sentinelTree = await sentinelApp.getState({ include_screenshot: false, tree_format: 'elements', full_output: true });",
      "const arm = sentinelTree.elements.find((e) => e.role === 'Button' && e.label === 'Hold foreground');",
      "await cua.call('click', { pid: sentinel.pid, window_id: sentinel.window_id, element_token: arm.element_token, delivery_mode: 'background' });",
      'await cua.sleep(150);',
      "const before = await cua.call('get_desktop_state', {metadata_only: 'pointer'});",
      "const background = await cua.call('click', { ...target, element_token: button.token, count: 1, delivery_mode: 'background' });",
      'await cua.sleep(500);',
      "const after = await cua.call('get_desktop_state', {metadata_only: 'pointer'});",
      'return {',
      '  typed: typed.value,',
      '  route: background.route ?? null, effect: background.effect ?? null,',
      '  cursor: [before.x, before.y, after.x, after.y],',
      '  window: { w: windowShot.screenshot_width, h: windowShot.screenshot_height },',
      '  desktop: { w: desktopShot.screenshot_width, h: desktopShot.screenshot_height }, savedDesktop',
      '};'
    ].join('\n');

    // The fixture observes the first native effect of the script. Cancel while
    // it sleeps and verify that the same script still returns its own receipt.
    const cancelCode = [
      'const list = await cua.listWindows();',
      'const row = (list.windows ?? list).find((w) => w.title === "mar-cua-fixture");',
      'const app = await cua.getApp({pid: row.pid, windowId: row.window_id});',
      'const state = await app.getState({include_screenshot:false, tree_format:"elements", full_output:true});',
      'const button = state.elements.find((e) => e.role === "Button" && e.label === "Increment");',
      'await cua.call("click", {pid: row.pid, window_id: row.window_id, element_token: button.element_token, delivery_mode:"background"});',
      'await cua.sleep(3000);',
      'return "finished";'
    ].join('\n');

    let journey, journeyClosed;
    try {
      await once(fixture, 'spawn');
      // Cold PowerShell startup and Add-Type compilation precede desktop
      // input. Give only this phase its own budget, never retry a click.
      await waitForLog(/FORM_SHOWN/, 90_000);
      await testPopupClick(runtime, fixtureDir, waitForLog);
      const config = join(output, 'journey-config.json');
      await writeFile(
        config,
        JSON.stringify({
          output,
          nodeDist,
          runtime,
          runtimeVersion:
            process.env.MAR_TEST_COMPUTER_USE_RUNTIME_VERSION ??
            JSON.parse(await readFile(join(runtime, 'manifest.json'), 'utf8')).runtimeVersion,
          code,
          cancelCode,
          fixtureDir
        }),
        { flag: 'wx' }
      );
      journey = spawn(
        process.execPath,
        [join(import.meta.dirname, 'support/computer-use-journey.mjs'), config],
        { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
      );
      let log = '';
      for (const stream of [journey.stdout, journey.stderr])
        stream.on('data', (bytes) => {
          log = (log + bytes).slice(-32000);
        });
      journeyClosed = once(journey, 'close');
      const [status] = await journeyClosed;
      await writeFile(join(output, 'journey.log'), log);
      assert.equal(status, 0, log);

      const report = JSON.parse(await readFile(join(output, 'runner-report.json'), 'utf8'));
      assert.equal(report.leaseReleased, true);
      assert.equal(report.executionCancellation, true);

      // The script's own receipt proves what it observed and did.
      const exec = report.results.find(
        (result) =>
          result.runId === 'async-normal' &&
          result.tool.endsWith('__wait') &&
          result.data?.script?.ok === true
      );
      assert(exec, 'the desktop script did not report success');
      // `exec` returned a taskId immediately (yieldMs: 0); the receipt, images and
      // value all arrive with the wait that observed the terminal state. There is
      // exactly one desktop dispatch for this run.
      assert.equal(
        report.results.filter(
          (result) =>
            result.runId === 'async-normal' &&
            result.tool.endsWith('__exec') &&
            result.data?.status === 'RUNNING'
        ).length,
        1,
        'the journey dispatched more than one desktop script'
      );
      assert(
        report.results.some(
          (result) => result.runId === 'async-normal' && result.code === 'COMPUTER_INPUT_INVALID'
        )
      );
      const value = exec.data.script.value;
      assert.equal(value.typed, 'MAR 中文 café 😀', 'Unicode text did not land exactly');
      assert.equal(value.route, 'accessibility', 'background click did not use the UIA route');
      assert.deepEqual(
        [value.cursor[0], value.cursor[1]],
        [value.cursor[2], value.cursor[3]],
        'a background click moved the physical pointer'
      );
      assert(value.window.w > 0 && value.window.h > 0);
      assert(value.desktop.w > 0 && value.desktop.h > 0);

      // Two independent PNG attachments reached the model: the window and the
      // primary display.
      assert.equal(report.images.length, 2, 'expected a window and a primary-display PNG');
      for (const image of report.images) assert.equal(image.magic, 'PNG');
      assert.deepEqual(
        report.images.map(({ width, height }) => [width, height]),
        [
          [value.window.w, value.window.h],
          [value.desktop.w, value.desktop.h]
        ]
      );

      // Foreground evidence comes from the fixture process itself, which reads
      // the real GetForegroundWindow HWND on every transition and again inside
      // the button handler at the instant the click is delivered. Verify the
      // target was not foreground; other applications may independently take focus.
      const events = report.fixtureLog;
      const fixtureEvents = events.join('\n');
      const targetHwnd = Number(/TARGET_HWND (\d+)/.exec(fixtureEvents)?.[1]);
      const sentinelHwnd = Number(/SENTINEL_HWND (\d+)/.exec(fixtureEvents)?.[1]);
      assert(Number.isInteger(targetHwnd) && targetHwnd > 0, fixtureEvents);
      assert(Number.isInteger(sentinelHwnd) && sentinelHwnd > 0, fixtureEvents);
      assert.notEqual(sentinelHwnd, targetHwnd, fixtureEvents);
      const clickIndex = events.findIndex((line) => /CLICK count=1/.test(line));
      assert(clickIndex > 0, 'the background click was never delivered');
      const armIndex = events.findIndex((line) => /SENTINEL_ARMED /.test(line));
      assert(armIndex >= 0 && armIndex < clickIndex, fixtureEvents);
      assert.equal(Number(/SENTINEL_ARMED (\d+)/.exec(events[armIndex])?.[1]), sentinelHwnd);
      const clickHwnd = Number(/fg=\w+ (\d+)/.exec(events[clickIndex])?.[1]);
      assert(Number.isInteger(clickHwnd) && clickHwnd > 0, events[clickIndex]);
      assert(
        events.slice(0, clickIndex).some((line) => /FG SENTINEL /.test(line)),
        fixtureEvents
      );
      // The click did not need the target to be foreground: at delivery time
      // some other window owned the foreground.
      assert.notEqual(clickHwnd, targetHwnd, 'the target was foreground when the click landed');
      // ...and the click did not make it foreground either: the fixture tags the
      // foreground HWND, so any TARGET sample means the target was raised.
      const afterClick = events.slice(clickIndex + 1);
      assert(
        !afterClick.some((line) => /FG TARGET /.test(line)),
        'the background click raised the target to the foreground'
      );
      assert(
        !afterClick.some((line) => /TARGET_ACTIVATED/.test(line)),
        'the target was activated after the background click'
      );

      // Cancellation: the dispatched script still finished and its receipt was
      // preserved; the lease is released normally.
      assert(
        report.results.some(
          (result) =>
            result.runId === 'explicit-cancel' &&
            result.data?.stopReason === 'CANCELLED' &&
            result.data.script?.value === 'finished'
        ),
        'the dispatched script receipt was dropped on cancellation'
      );
      await benchmarkDesktop('mar-cua-fixture');
    } finally {
      try {
        if (journey && journey.exitCode === null) {
          journey.kill();
          await journeyClosed;
        }
      } finally {
        if (fixture.exitCode === null) fixture.kill();
        await fixtureClosed;
      }
    }
  }
);

async function testPopupClick(runtime, fixtureDir, waitForLog) {
  const entry = join(runtime, 'node_modules/@trycua/cua-driver/dist/index.js');
  const { CuaDriver } = await import(pathToFileURL(entry).href);
  const driver = CuaDriver.create({ embedded: true });
  try {
    async function click(log, marker, button) {
      const point = new RegExp(`${marker} (-?\\d+) (-?\\d+)`).exec(log);
      assert(point, `${marker}: fixture did not record the click point`);
      const args = { scope: 'desktop', x: Number(point[1]), y: Number(point[2]), button };
      const receipt = await driver.callTool(
        'run_script',
        JSON.stringify({ script: `return await cua.call('click', ${JSON.stringify(args)});` })
      );
      assert.equal(receipt.isError, false, receipt.text);
      const report = JSON.parse(receipt.structuredJson);
      assert.equal(report.ok, true, receipt.text);
      assert.equal(report.value.effect, 'unverifiable');
    }

    // Do not use a point recorded before native library initialization.
    await writeFile(join(fixtureDir, 'prepare-popup'), '', { flag: 'wx' });
    const readyLog = await waitForLog(/FORM_READY/);
    await click(readyLog, 'POPUP_TARGET', 'right');
    const opened = await waitForLog(/POPUP_ITEM /);
    await click(opened, 'POPUP_ITEM', 'left');
    const selected = await waitForLog(/POPUP_COMMAND/);
    assert.equal(selected.match(/POPUP_COMMAND/g)?.length, 1);
    // Some popup toolkits still run the command after forced activation. Detect
    // the unwanted focus transfer independently of the command's side effect.
    assert.doesNotMatch(
      selected.slice(opened.indexOf('POPUP_ITEM '), selected.indexOf('POPUP_COMMAND')),
      /TARGET_DEACTIVATED/,
      'desktop click took focus away from the popup owner before selecting the item'
    );
  } finally {
    try {
      await driver.shutdown();
    } finally {
      driver.uniffiDestroy();
    }
  }
}
