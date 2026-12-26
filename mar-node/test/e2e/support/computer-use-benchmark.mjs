// Run only while the journey's isolated fixture is alive. Each block has its
// own Driver. On macOS keep the process that proved capture and AX access.
import assert from 'node:assert/strict';
import { sampleBlock } from './computer-use-samples.mjs';
import { execFile } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

export async function benchmarkDesktop(window, env = process.env) {
  const output = env.MAR_CUA_BENCHMARK;
  if (!output) return;
  // The parent also needs this boundary when a sample process times out.
  await writeFile(join(output, 'benchmark.started'), '', { flag: 'wx' });
  const blocks = [];
  for (let index = 0; index < 4; index++) {
    const path = join(output, `samples-${index}.json`);
    const args = [
      env.MAR_TEST_COMPUTER_USE_RUNTIME,
      JSON.stringify(typeof window === 'string' ? { title: window } : window),
      path
    ];
    if (process.platform === 'darwin') await sampleBlock(...args);
    else
      await promisify(execFile)(
        process.execPath,
        [join(import.meta.dirname, 'computer-use-samples.mjs'), ...args],
        { env, timeout: 60000, killSignal: 'SIGKILL' }
      );
    const block = JSON.parse(await readFile(path, 'utf8'));
    if (index) {
      assert.deepEqual(block.screen, blocks[0].screen, 'Different desktop sizes');
      assert.deepEqual(Object.keys(block.samples), Object.keys(blocks[0].samples));
    }
    blocks.push(block);
  }
  const metrics = {};
  for (const scenario of Object.keys(blocks[0].samples)) {
    const ms = blocks.flatMap((b) => b.samples[scenario]).sort((a, b) => a - b);
    assert.equal(ms.length, 80);
    assert(ms.every((x) => Number.isFinite(x) && x > 0));
    metrics[scenario] = {
      candidate: {
        n: ms.length,
        p50: (ms[ms.length / 2 - 1] + ms[ms.length / 2]) / 2,
        p95: ms[Math.ceil(ms.length * 0.95) - 1]
      }
    };
  }
  await writeFile(
    join(output, 'benchmark.json'),
    JSON.stringify({ unit: 'ms', warmupsPerBlock: 4, metrics, blocks }, null, 2)
  );
}
