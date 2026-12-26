// Historical timings are advisory data. Never import code or resolve paths
// from a previous report, and never fail an otherwise valid desktop journey.
import { readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

export function comparePrevious(current, previous) {
  const before = previous?.benchmark;
  const screen = before?.blocks?.[0]?.screen;
  const now = current.benchmark;
  if (
    previous?.status !== 'passed' ||
    previous.target !== current.target ||
    before?.unit !== 'ms' ||
    !Array.isArray(screen) ||
    screen.length !== 2 ||
    !screen.every((n, i) => n === now.blocks[0].screen[i])
  )
    return;
  const metrics = {};
  for (const [name, { candidate }] of Object.entries(now.metrics)) {
    const reference = before.metrics?.[name]?.candidate;
    if (
      reference?.n !== candidate.n ||
      !Number.isFinite(reference.p50) ||
      reference.p50 <= 0 ||
      !Number.isFinite(reference.p95) ||
      reference.p95 < reference.p50
    )
      continue;
    metrics[name] = Object.fromEntries(
      ['p50', 'p95'].map((k) => [k, (100 * (candidate[k] - reference[k])) / reference[k]])
    );
  }
  if (Object.keys(metrics).length)
    return { id: previous.candidate?.id, buildRun: previous.buildRun, metrics };
}

export async function recentComparison(current, runs) {
  const dirs = await readdir(runs, { withFileTypes: true });
  const paths = dirs
    .filter((d) => d.isDirectory() && d.name.startsWith('cua-accept-'))
    .map((d) => join(runs, d.name, 'summary.json'));
  const records = await Promise.all(
    paths.map(async (path) => ({ path, time: (await stat(path).catch(() => null))?.mtimeMs ?? 0 }))
  );
  for (const { path, time } of records.sort((a, b) => b.time - a.time)) {
    if (!time) continue;
    try {
      const result = comparePrevious(current, JSON.parse(await readFile(path, 'utf8')));
      if (result) return result;
    } catch {
      /* An incomplete historical report is not evidence. */
    }
  }
}
