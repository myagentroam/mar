import { appendDesktop } from '../src/preload/performance-report.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { cpuSampler, cpuUsage, graphicsDevice } from '../src/main/performance-samples.ts';

test('only the active renderer contributes; unavailable CPU is not zero', () => {
  const metric = (type, pid, percentCPUUsage) => ({ type, pid, cpu: { percentCPUUsage } });
  assert.deepEqual(
    cpuUsage(
      [metric('Tab', 10, 80), metric('Tab', 11, 0), metric('Browser', 1, 6), metric('GPU', 3, 3)],
      11
    ),
    { main: 6, renderer: 0, gpuProcess: 3 }
  );
  assert.deepEqual(cpuUsage([metric('GPU', 2, NaN)], 11), {
    main: null,
    renderer: null,
    gpuProcess: null
  });
});
test('only GPU model and driver are retained, even on hybrid systems', () => {
  assert.deepEqual(
    graphicsDevice({
      gpuDevice: [
        { deviceString: 'unused' },
        { active: true, deviceString: 'GPU', driverVersion: '1.0', deviceId: 45 }
      ],
      auxAttributes: { path: 'private' }
    }),
    { model: 'GPU', driver: '1.0' }
  );
  assert.deepEqual(
    graphicsDevice({ gpuDevice: [{ deviceString: '' }], auxAttributes: { glRenderer: 'ANGLE' } }),
    { model: 'ANGLE', driver: null }
  );
  assert.deepEqual(graphicsDevice(null), { model: null, driver: null });
});
test('a frame crossing two intervals is linked to both, with one Web payload', () => {
  const frames = [
    { startTimeMs: 950, durationMs: 110 },
    { startTimeMs: 2000, durationMs: 90 }
  ];
  const web = {
    browser: { performanceTimeOrigin: 5000 },
    recentLongAnimationFrames: frames,
    snapshot: { health: 'warning' }
  };
  const report = JSON.parse(
    appendDesktop(JSON.stringify(web), {
      samples: [
        { from: 5000, to: 6000 },
        { from: 6000, to: 7000 }
      ]
    })
  );
  assert.deepEqual(
    report.desktop.samples.map((s) => s.longFrameIndexes),
    [[0], [0]]
  );
  assert.deepEqual(report.recentLongAnimationFrames, frames);
  assert.deepEqual(report.snapshot, web.snapshot);
  assert.deepEqual(JSON.parse(appendDesktop('{}', { samples: [] })), { desktop: { samples: [] } });
});

test('a failed CPU reading needs a new baseline before reporting percentages', () => {
  let fail = false;
  const sample = cpuSampler(() => {
    if (fail) throw new Error('renderer exited');
    return cpuUsage([{ type: 'Browser', cpu: { percentCPUUsage: 4 } }], 1);
  });
  assert.equal(sample().main, null);
  assert.equal(sample().main, 4);
  fail = true;
  assert.equal(sample().main, null);
  fail = false;
  assert.equal(sample().main, null);
  assert.equal(sample().main, 4);
});
