import { posix } from 'node:path';
// Select the owning package and its existing runner mode without loading user code.
const escapeTitle = (title) => title.replace(/[.*+?^$()|[\]\\]/gu, '\\$&');
function vitestCommand(path, item, available, scripts) {
  for (let cwd = posix.dirname(path); ; cwd = posix.dirname(cwd)) {
    const file = posix.relative(cwd, path);
    const pkg = scripts.get(cwd) ?? {};
    const mode = file.endsWith('.memory.ts')
      ? 'memory'
      : file.startsWith('test/performance/')
        ? 'performance'
        : file.startsWith('test/e2e/')
          ? 'e2e'
          : 'unit';
    const special = mode === 'e2e' ? 'test:e2e:real' : 'test:' + mode;
    const candidate = pkg[special] ?? pkg['test:' + mode] ?? pkg.test ?? '';
    const script = candidate.includes('vitest') ? candidate : '';
    const config =
      script.match(/--config\s+(vitest[.\w-]+)(?:\s|$)/u)?.[1] ??
      ['vitest.config.ts', 'vitest.config.mts'].find((name) =>
        available.has(posix.join(cwd, name))
      );
    if (config || /\bvitest run\b/u.test(script)) {
      const gc = script.includes('--expose-gc');
      const prepare = script
        .split(/\b(?:vitest run|node --expose-gc)\b/u)[0]
        .split('&&')
        .filter((x) => x.trim())
        .map((x) => x.trim());
      return [
        {
          kind: 'discover',
          cwd,
          command: gc ? 'node' : 'pnpm',
          scope: item.dynamic ? 'file' : 'title',
          ...(prepare.length ? { prepare } : {}),
          ...(mode === 'e2e'
            ? { requires: 'Check E2E prerequisites and live model authorization before loading' }
            : {}),
          args: [
            ...(gc ? ['--expose-gc', './node_modules/vitest/vitest.mjs'] : ['exec', 'vitest']),
            'list',
            ...(config ? ['--config', config] : []),
            file,
            ...(script.includes('--no-file-parallelism') ? ['--no-file-parallelism'] : []),
            ...(item.dynamic
              ? []
              : [
                  '-t',
                  '^' + escapeTitle(item.runnerTitle ?? item.title.split(' > ').join(' ')) + '$'
                ]),
            '--json'
          ]
        }
      ];
    }
    if (cwd === '.') return [];
  }
}
export function createRunnerCommands({ available, scripts, platform, integrationFiles }) {
  return function runnerCommands(path, runner, entries, item) {
    if (runner === 'vitest') return vitestCommand(path, item, available, scripts);
    if (runner === 'node') {
      const focused = !item.dynamic && !item.title.includes(' > ');
      return [
        {
          kind: 'execute',
          cwd: '.',
          command: 'node',
          scope: focused ? 'title' : 'file',
          ...(/(?:^|\/)test\/e2e\//u.test(path)
            ? { requires: 'Check platform, native prerequisites and isolation before execution' }
            : {}),
          args: [
            ...(/\.tsx?$/u.test(path) ? ['--import', 'tsx'] : []),
            '--test',
            ...(focused ? ['--test-name-pattern', '^' + escapeTitle(item.title) + '$'] : []),
            path
          ]
        }
      ];
    }
    if (runner === 'playwright' && available.has('scripts/test-e2e.mjs')) {
      // The wrapper owns database/build isolation; listing is not execution evidence.
      const compiledListArgs = platform === 'win32' ? ['--windows', '--list'] : ['--list'];
      return entries.map((entry) => {
        const artifactArgs = entry.endsWith('/release-smoke.spec.ts')
          ? ['test:smoke', ...compiledListArgs]
          : entry.endsWith('/release-artifact-regression.spec.ts')
            ? ['test:e2e', '--artifact-regression', ...compiledListArgs]
            : null;
        const integration = integrationFiles.includes(entry.replace(/^test\/e2e\//u, ''));
        return {
          scope: artifactArgs ? 'fixed' : item.dynamic ? 'entry' : 'title',
          kind: 'discover',
          cwd: '.',
          command: 'pnpm',
          args: artifactArgs ?? [
            integration ? 'test:integration' : 'test:e2e',
            '--list',
            entry,
            ...(integration ? [] : ['--project', 'chromium']),
            ...(!item.dynamic
              ? ['--grep', escapeTitle(item.runnerTitle ?? item.title.split(' > ').join(' ')) + '$']
              : [])
          ]
        };
      });
    }
    return [];
  };
}
