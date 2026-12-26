import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, open, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { benchmarkDesktop } from './support/computer-use-benchmark.mjs';

// Opt-in real-desktop E2E on Linux. It starts its own Xvfb display, observes
// root pointer events with xev, and uses xmessage windows as fixtures.
// Nothing touches the caller's desktop.
//
// Required: MAR_TEST_COMPUTER_USE_RUNTIME=<extracted managed runtime dir with manifest.json>
// Optional: MAR_TEST_COMPUTER_USE_RUNTIME_VERSION (defaults to the supplied manifest)
const runtime = process.env.MAR_TEST_COMPUTER_USE_RUNTIME;
const enabled = process.platform === 'linux' && Boolean(runtime);

const waitFor = async (check, message, timeoutMs = 20_000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error(message);
};

const commandOk = (command, args, env) =>
  new Promise((done) => {
    const child = spawn(command, args, { env, stdio: 'ignore' });
    child.on('error', () => done(false));
    child.on('close', (code) => done(code === 0));
  });

test(
  'managed Computer Use: PNGs, an unobscured control indicator, and physical pointer movement',
  {
    skip: enabled ? false : 'Needs MAR_TEST_COMPUTER_USE_RUNTIME and a Linux X11 display.',
    timeout: 240_000
  },
  async () => {
    assert(runtime);
    for (const tool of ['Xvfb', 'stdbuf', 'xev', 'xmessage', 'xwininfo'])
      assert(await commandOk('which', [tool]), `${tool} is required for this E2E`);

    const artifacts = process.env.MAR_TEST_ARTIFACT_DIR ?? tmpdir();
    await mkdir(artifacts, { recursive: true });
    const output = await mkdtemp(join(artifacts, 'mar-cua-linux-'));
    console.log(`Computer Use evidence: ${output}`);
    const xdg = join(output, 'xdg');
    await mkdir(xdg, { recursive: true });
    const env = { ...process.env, WAYLAND_DISPLAY: '', XDG_RUNTIME_DIR: xdg };
    const children = [];
    const start = (command, args) => {
      const child = spawn(command, args, { env, stdio: 'ignore' });
      children.push(child);
      return child;
    };
    try {
      const xvfb = spawn(
        'Xvfb',
        // Do not reset the display between clients, including the first
        // connection immediately after Xvfb reports its display number.
        ['-displayfd', '1', '-screen', '0', '1024x768x24', '-nolisten', 'tcp', '-noreset'],
        {
          env,
          stdio: ['ignore', 'pipe', 'inherit']
        }
      );
      children.push(xvfb);
      const [display] = await Promise.race([
        once(xvfb.stdout, 'data', { signal: AbortSignal.timeout(10_000) }),
        once(xvfb, 'close', { signal: AbortSignal.timeout(10_000) }).then(() => {
          throw new Error('Xvfb exited before reporting its display');
        })
      ]);
      assert.match(String(display).trim(), /^\d+$/);
      env.DISPLAY = `:${String(display).trim()}`;
      // Observe delivery to the root, independently of the Driver's receipt.
      const mouseLog = join(output, 'xev.log');
      const eventOutput = await open(mouseLog, 'wx');
      try {
        children.push(
          spawn('stdbuf', ['-oL', 'xev', '-display', env.DISPLAY, '-root', '-event', 'mouse'], {
            env,
            stdio: ['ignore', eventOutput.fd, 'inherit']
          })
        );
      } finally {
        await eventOutput.close();
      }
      // On this isolated root, xev is the only client selecting button events.
      // Its process starting does not mean the server has registered its mask.
      await waitFor(
        () =>
          new Promise((done) => {
            execFile(
              'xwininfo',
              ['-root', '-events'],
              { env: { ...env, LC_ALL: 'C' } },
              (err, text) => done(!err && /^\s+ButtonPress$/mu.test(text))
            );
          }),
        'xev did not subscribe to root button events',
        5_000
      );
      start('xmessage', [
        '-title',
        'mar-cua-linux-fixture',
        '-geometry',
        '360x130+40+40',
        'Cua fixture'
      ]);
      await waitFor(
        () => commandOk('xwininfo', ['-name', 'mar-cua-linux-fixture'], env),
        'Xvfb fixture window did not appear'
      );

      const config = join(output, 'journey.json');
      await writeFile(
        config,
        JSON.stringify({
          output,
          nodeDist: resolve(
            process.env.MAR_TEST_NODE_DIST ?? join(import.meta.dirname, '../../dist')
          ),
          runtime,
          runtimeVersion:
            process.env.MAR_TEST_COMPUTER_USE_RUNTIME_VERSION ??
            JSON.parse(await readFile(join(runtime, 'manifest.json'), 'utf8')).runtimeVersion
        }),
        { flag: 'wx' }
      );
      const journey = spawn(
        process.execPath,
        [join(import.meta.dirname, 'support/computer-use-linux-journey.mjs'), config],
        { env, stdio: ['ignore', 'pipe', 'pipe'] }
      );
      children.push(journey);
      let log = '';
      for (const stream of [journey.stdout, journey.stderr])
        stream.on('data', (bytes) => {
          log = (log + bytes).slice(-32000);
        });
      const journeyStatus = new Promise((done) => journey.on('close', done));
      await waitFor(
        () => commandOk('xwininfo', ['-name', 'AI CONTROL'], env),
        'Control indicator did not appear',
        5_000
      );
      // This ordinary window is mapped after the indicator and covers the badge
      // and top edge. Keep it mapped until the journey has verified both pixels.
      start('xmessage', [
        '-title',
        'mar-cua-late-window',
        '-geometry',
        '320x44+0+0',
        '-borderwidth',
        '0',
        '-background',
        'white',
        'Late window'
      ]);
      const status = await journeyStatus;
      await writeFile(join(output, 'journey.log'), log);
      assert.equal(status, 0, log);

      const report = JSON.parse(await readFile(join(output, 'report.json'), 'utf8'));
      assert.equal(report.outcome, 'SUCCEEDED', JSON.stringify(report.error));
      assert.equal(report.completed, true);
      assert.equal(report.error, null, JSON.stringify(report.error));
      assert.equal(report.savedCount, 6);
      assert.equal(report.indicatorVisible, true);
      const pointerEvents = await readFile(mouseLog, 'utf8');
      assert.match(pointerEvents, /ButtonPress event,[^\n]*synthetic NO/u);
      assert.equal(await commandOk('xwininfo', ['-name', 'AI CONTROL'], env), false);

      // Two independent PNGs: the fixture window and the primary display.
      assert.equal(report.images.length, 2, JSON.stringify(report.images));
      assert.deepEqual(
        report.images.map((image) => image.magic),
        ['PNG', 'PNG']
      );
      const value = report.value;
      assert.deepEqual(
        report.images.map((image) => [image.width, image.height]),
        [
          [value.window.width, value.window.height],
          [value.desktop.width, value.desktop.height]
        ]
      );

      // The physical pointer really moved on the X server, not just in a receipt.
      assert.notDeepEqual([value.before.x, value.before.y], [value.after.x, value.after.y]);
      assert.deepEqual([value.after.x, value.after.y], [value.target.x, value.target.y]);

      // Sizes come from the Driver itself.
      assert.equal(value.screen.width, value.desktop.width);
      assert.equal(value.screen.height, value.desktop.height);
      await benchmarkDesktop('mar-cua-linux-fixture', { ...env, MAR_CUA_XVFB: env.DISPLAY });
    } finally {
      for (const child of children) child.kill();
    }
  }
);
