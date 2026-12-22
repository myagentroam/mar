import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import {
  assertSmokeReport,
  e2eOptions,
  integrationTestFiles,
  smokeTestTitles,
  smokeTitlesForPlatform
} from '../../scripts/test-e2e-policy.mjs';
import { killPlaywrightProcesses } from '../../scripts/test-e2e-processes.mjs';

test(
  'Linux cleanup kills detached Playwright processes only for this launch',
  {
    skip: process.platform !== 'linux',
    timeout: 10_000
  },
  async () => {
    const runId = randomUUID();
    const owner = randomUUID();
    const start = (id) =>
      spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(1), 5000)'], {
        detached: true,
        stdio: 'ignore',
        env: { MAR_TEST_RUN_ID: runId, OTHER_MAR_PLAYWRIGHT_OWNER: owner, MAR_PLAYWRIGHT_OWNER: id }
      });
    const owned = start(owner);
    const other = start(`${owner}-other`);
    try {
      await Promise.all([once(owned, 'spawn'), once(other, 'spawn')]);
      const exited = once(owned, 'exit');
      killPlaywrightProcesses(owner);
      assert.deepEqual(await exited, [null, 'SIGKILL']);
      assert.equal(other.signalCode, null);
      assert.ok(other.kill('SIGTERM'));
      assert.deepEqual(await once(other, 'exit'), [null, 'SIGTERM']);
    } finally {
      owned.kill('SIGKILL');
      other.kill('SIGKILL');
    }
  }
);

test('release smoke is Linux-only by default and cannot be narrowed', () => {
  assert.equal(e2eOptions(['--smoke'], 'linux').mode, 'smoke');
  assert.throws(() => e2eOptions(['--smoke'], 'win32'), /SMOKE_PLATFORM_INVALID/);
  assert.equal(e2eOptions(['--smoke', '--windows'], 'win32').mode, 'smoke');
  assert.throws(() => e2eOptions(['--smoke', '--windows'], 'linux'), /SMOKE_PLATFORM_INVALID/);
  assert.throws(
    () => e2eOptions(['--smoke', '--grep', 'health'], 'linux'),
    /SMOKE_SELECTION_FIXED/
  );
  assert.throws(() => e2eOptions(['--windows'], 'linux'), /E2E_MODE_INVALID/);
  assert.throws(() => e2eOptions(['--smoke', '--integration'], 'linux'), /E2E_MODE_INVALID/);
});

test('integration selection preserves the existing runner arguments without a browser stack', () => {
  const options = e2eOptions(['--integration', 'test/e2e/server-auth.spec.ts']);
  assert.equal(options.mode, 'integration');
  assert.deepEqual(options.arguments, ['test/e2e/server-auth.spec.ts', '--project=integration']);
  assert.equal(e2eOptions(['--project', 'integration']).mode, 'integration');
  assert.equal(e2eOptions(['--list']).list, true);
  assert.equal(e2eOptions(['--project', 'firefox']).mode, 'full');
  assert.throws(
    () => e2eOptions(['--integration', '--project=chromium']),
    /E2E_PROJECT_SELECTION_INVALID/
  );
  assert.throws(
    () => e2eOptions(['--project=integration', '--project=firefox']),
    /E2E_PROJECT_SELECTION_INVALID/
  );
  assert.equal(new Set(integrationTestFiles).size, integrationTestFiles.length);
});

function report(status = 'expected', platform = 'linux') {
  return {
    errors: [],
    suites: [
      {
        suites: [
          {
            specs: smokeTitlesForPlatform(platform).map((title) => ({
              title,
              ok: true,
              tests: [{ projectName: 'chromium', status, results: [{ status: 'passed' }] }]
            }))
          }
        ]
      }
    ]
  };
}

test('standalone browser fixtures require explicit files and do not select service projects', () => {
  const file = 'test/e2e/file-tabs-rendering.spec.ts';
  assert.deepEqual(e2eOptions(['--fixtures', file]), {
    mode: 'fixtures',
    list: false,
    arguments: [file, '--project=chromium']
  });
  assert.equal(e2eOptions(['--fixtures', file, '--project', 'firefox']).mode, 'fixtures');
  assert.deepEqual(e2eOptions(['--fixtures', file, '--project=webkit', '--list']), {
    mode: 'fixtures',
    list: true,
    arguments: [file, '--project=webkit', '--list']
  });
  assert.throws(() => e2eOptions([file, '--project=webkit']), /E2E_PROJECT_SELECTION_INVALID/);
  assert.throws(
    () => e2eOptions(['--fixtures', '--project=webkit']),
    /E2E_FIXTURE_SELECTION_REQUIRED/
  );
  assert.throws(() => e2eOptions(['--fixtures']), /E2E_FIXTURE_SELECTION_REQUIRED/);
  assert.throws(
    () => e2eOptions(['--fixtures', '--grep', 'File tabs']),
    /E2E_FIXTURE_SELECTION_REQUIRED/
  );
  for (const mode of ['--smoke', '--integration'])
    assert.throws(() => e2eOptions(['--fixtures', mode, file]), /E2E_MODE_INVALID/);
  assert.throws(
    () => e2eOptions(['--fixtures', file, '--project=integration']),
    /E2E_PROJECT_SELECTION_INVALID/
  );
});

test('standalone fixture configuration needs no database, license or implicit application origin', () => {
  const root = resolve(import.meta.dirname, '../..');
  const runId = `fixture-policy-${randomUUID()}`;
  const env = { ...process.env };
  for (const name of Object.keys(env))
    if (name.startsWith('MAR_TEST_') || name.startsWith('MAR_E2E_')) delete env[name];
  const output = execFileSync(
    process.execPath,
    [
      '--import',
      'tsx',
      '--input-type=module',
      '-e',
      "import config from './playwright.config.mts'; console.log(JSON.stringify({servers:config.webServer,origin:config.use.baseURL ?? null,webkit:config.projects.find(project=>project.name==='webkit')?.use.browserName}));"
    ],
    {
      cwd: root,
      env: { ...env, MAR_E2E_MODE: 'fixtures', MAR_TEST_RUN_ID: runId },
      encoding: 'utf8',
      timeout: 30_000
    }
  );
  assert.deepEqual(JSON.parse(output), { servers: [], origin: null, webkit: 'webkit' });
  assert.equal(existsSync(resolve(root, `test/runs/playwright-license-${runId}.json`)), false);
  assert.equal(existsSync(resolve(root, `test/runs/playwright-license-host-${runId}.txt`)), false);
});

test('smoke requires every fixed journey once and rejects skipped, flaky, missing and failed runs', () => {
  assert.doesNotThrow(() => assertSmokeReport(report(), 'linux'));
  for (const status of ['skipped', 'flaky', 'unexpected'])
    assert.throws(() => assertSmokeReport(report(status), 'linux'), /SMOKE_REQUIRED_TEST_FAILED/);
  assert.throws(
    () => assertSmokeReport({ suites: [], errors: [] }, 'linux'),
    /SMOKE_REQUIRED_TEST_MISSING/
  );
  const incomplete = report();
  incomplete.suites[0].suites[0].specs.pop();
  assert.throws(() => assertSmokeReport(incomplete, 'linux'), /SMOKE_REQUIRED_TEST_MISSING/);
  const duplicate = report();
  duplicate.suites[0].suites[0].specs.push(duplicate.suites[0].suites[0].specs[0]);
  assert.throws(() => assertSmokeReport(duplicate, 'linux'), /SMOKE_REQUIRED_TEST_MISSING/);
  const broken = report();
  broken.errors.push({ message: 'setup failed' });
  assert.throws(() => assertSmokeReport(broken, 'linux'), /SMOKE_RUN_FAILED/);
  const notExecuted = report();
  notExecuted.suites[0].suites[0].specs[0].tests[0].results = [];
  assert.throws(() => assertSmokeReport(notExecuted, 'linux'), /SMOKE_REQUIRED_TEST_FAILED/);
  for (const mutate of [
    (spec) => {
      spec.ok = false;
    },
    (spec) => {
      spec.tests[0].projectName = 'firefox';
    },
    (spec) => {
      spec.tests[0].results[0].status = 'skipped';
    },
    (spec) => {
      spec.tests[0].results.push({ status: 'passed' });
    }
  ]) {
    const invalid = report();
    mutate(invalid.suites[0].suites[0].specs[0]);
    assert.throws(() => assertSmokeReport(invalid, 'linux'), /SMOKE_REQUIRED_TEST_FAILED/);
  }
});

test('development API proxies preserve the browser Host for preview resources', () => {
  execFileSync(
    process.execPath,
    [
      '--import',
      'tsx',
      '--input-type=module',
      '-e',
      `
    import assert from 'node:assert/strict';
    import configure from './mar-web-console/vite.config.ts';
    const {server} = await configure({command:'serve',mode:'development'});
    for (const route of ['/api','/api/node/connect']) {
      assert.equal(server.proxy[route].changeOrigin,false);
    }
  `
    ],
    { cwd: resolve(import.meta.dirname, '../..'), timeout: 30000 }
  );
});

test('browser modes select the correct Web host and report the release Web build', () => {
  const root = resolve(import.meta.dirname, '../..');
  const workspace = mkdtempSync(resolve(tmpdir(), 'mar-smoke-server-config-'));
  const env = { ...process.env };
  for (const name of Object.keys(env))
    if (name.startsWith('MAR_TEST_') || name.startsWith('MAR_E2E_')) delete env[name];
  function inspect(mode, { packageRoot, prebuiltWeb, defaultPorts } = {}) {
    const runId = `server-policy-${randomUUID()}`;
    const output = execFileSync(
      process.execPath,
      [
        '--import',
        import.meta.resolve('tsx'),
        '--input-type=module',
        '-e',
        `import config from ${JSON.stringify(new URL('../../playwright.config.mts', import.meta.url).href)};
       import assert from 'node:assert/strict';
       import {resolvePlaywrightTestDatabase} from ${JSON.stringify(new URL('../e2e/support/playwright-test-database.ts', import.meta.url).href)};
       const run = ${JSON.stringify(runId)};
       assert.equal(process.env.MAR_TEST_RUN_ID,run);
       const [server,web] = config.webServer;
       assert.equal(config.outputDir, './test/runs/playwright-' + run);
       assert.equal(config.reporter.find(([name]) => name === 'json')[1].outputFile, './test/runs/playwright-results-' + run + '.json');
       assert.equal(server.env.MAR_DATA_DIR, 'test/runs/playwright-server-' + run);
       assert.equal(server.env.MAR_SECURE_COOKIES, 'false');
       assert.equal(server.env.MAR_PUBLIC_ORIGIN, config.use.baseURL);
       if (web) assert.equal(web.env.MAR_DEV_WEB_EXTERNAL_ORIGIN, config.use.baseURL);
       assert.ok(server.env.MAR_DATABASE_URL === resolvePlaywrightTestDatabase(run).databaseUrl);
       assert.ok(server.env.MAR_LICENSE_PUBLIC_KEY && server.env.MAR_LICENSE_PUBLIC_KEY === process.env.MAR_TEST_LICENSE_PUBLIC_KEY);
       for (const {command} of config.webServer) {
         assert.ok(!command.includes(server.env.MAR_DATABASE_URL));
         assert.ok(!command.includes(server.env.MAR_LICENSE_PUBLIC_KEY));
       }
       console.log(JSON.stringify({baseURL: config.use.baseURL, nodePort: process.env.MAR_E2E_SERVER_PORT,
       webSource: config.metadata?.marWebSource,
       servers: config.webServer.map(({ command, url, reuseExistingServer, env }) =>
         ({ command, url, reuseExistingServer, webRoot: env.MAR_WEB_ROOT }))}));`
      ],
      {
        cwd: workspace,
        env: {
          ...env,
          MAR_E2E_MODE: mode,
          MAR_TEST_RUN_ID: runId,
          MAR_TEST_DATABASE_ADMIN_URL: 'mysql://fixture:fixture@127.0.0.1:1',
          ...(!defaultPorts && { MAR_E2E_WEB_PORT: '50001', MAR_E2E_SERVER_PORT: '50002' }),
          ...(prebuiltWeb ? { MAR_E2E_PREBUILT_WEB: '1' } : {}),
          ...(packageRoot ? { MAR_E2E_PRODUCTION_PACKAGE: packageRoot } : {})
        },
        encoding: 'utf8',
        timeout: 30_000
      }
    );
    return JSON.parse(output);
  }
  try {
    const isolated = inspect('full', { defaultPorts: true });
    const ports = isolated.servers.map(({ url }) => new URL(url).port);
    assert.equal(new Set(ports).size, 2);
    for (const port of ports) assert.ok(port && !['5090', '5093'].includes(port));
    const smoke = inspect('smoke');
    assert.equal(smoke.nodePort, '50001');
    assert.equal(smoke.baseURL, 'http://127.0.0.1:50001');
    assert.deepEqual(smoke.servers, [
      {
        command: 'node mar-server/dist/main.js',
        url: `${smoke.baseURL}/health`,
        reuseExistingServer: false,
        webRoot: resolve(workspace, 'mar-server/web')
      }
    ]);
    const full = inspect('full');
    assert.equal(full.nodePort, '50002');
    assert.equal(full.servers.length, 2);
    assert.match(full.servers[0].command, /playwright-server\.ts/u);
    assert.match(full.servers[1].command, /web-console dev/u);
    assert.equal(full.webSource, undefined);
    const prebuilt = inspect('full', { prebuiltWeb: true });
    assert.equal(prebuilt.nodePort, '50001');
    assert.equal(prebuilt.webSource, 'server-build');
    assert.deepEqual(prebuilt.servers, [{ ...smoke.servers[0], command: full.servers[0].command }]);
    const packageRoot = resolve(root, 'fixture-package');
    const packaged = inspect('full', { packageRoot, prebuiltWeb: true });
    assert.equal(packaged.nodePort, '50001');
    assert.equal(packaged.webSource, undefined);
    assert.deepEqual(packaged.servers, [
      {
        ...smoke.servers[0],
        command: full.servers[0].command,
        webRoot: resolve(packageRoot, 'web')
      }
    ]);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test('Linux and Windows both require the same single smoke; artifact regressions are separate', () => {
  assert.equal(smokeTestTitles.length, 1);
  assert.deepEqual(smokeTitlesForPlatform('win32'), smokeTitlesForPlatform('linux'));
  assert.doesNotThrow(() => assertSmokeReport(report(), 'win32'));
  assert.equal(e2eOptions(['--artifact-regression'], 'linux').mode, 'artifact-regression');
  assert.equal(
    e2eOptions(['--artifact-regression', '--windows'], 'win32').mode,
    'artifact-regression'
  );
  assert.throws(
    () => e2eOptions(['--smoke', '--artifact-regression'], 'linux'),
    /E2E_MODE_INVALID/
  );
});

test('listing pure integration tests does not require database credentials or generate fixtures', () => {
  const root = resolve(import.meta.dirname, '../..');
  const home = mkdtempSync(resolve(tmpdir(), 'mar-e2e-list-'));
  const env = { ...process.env, HOME: home };
  for (const name of Object.keys(env))
    if (name.startsWith('MAR_TEST_') || name.startsWith('MAR_E2E_')) delete env[name];
  const runId = `list-policy-${randomUUID()}`;
  env.MAR_TEST_RUN_ID = runId;
  try {
    const output = execFileSync(
      process.execPath,
      [
        '--import',
        'tsx',
        'scripts/test-e2e.mjs',
        '--integration',
        'test/e2e/server-database-identity.spec.ts',
        '--list',
        '--grep',
        'Core installation seeds both mail locales once and preserves them on retry$'
      ],
      { cwd: root, env, encoding: 'utf8', timeout: 30_000 }
    );
    assert.match(output, /\[integration\]/);
    assert.match(output, /Total: 1 test in 1 file/);
    assert.doesNotMatch(output, /\[chromium\]/);
    assert.doesNotMatch(output, /\[firefox\]/);
    assert.equal(existsSync(resolve(root, `test/runs/playwright-license-${runId}.json`)), false);
    assert.equal(
      existsSync(resolve(root, `test/runs/playwright-license-host-${runId}.txt`)),
      false
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test(
  'release smoke does not inherit source loaders or development conditions',
  {
    skip: !['linux', 'win32'].includes(process.platform)
  },
  () => {
    const root = resolve(import.meta.dirname, '../..');
    const directory = mkdtempSync(resolve(tmpdir(), 'mar-smoke-options-'));
    const preload = resolve(directory, 'preload.cjs');
    const log = resolve(directory, 'processes.jsonl');
    writeFileSync(
      preload,
      `require('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv[1]) + '\\n');`
    );
    const env = {
      ...process.env,
      NODE_OPTIONS: `--conditions=development --require ${JSON.stringify(preload)}`
    };
    for (const name of Object.keys(env))
      if (name.startsWith('MAR_TEST_') || name.startsWith('MAR_E2E_')) delete env[name];
    env.MAR_TEST_RUN_ID = `smoke-options-${randomUUID()}`;
    try {
      const output = execFileSync(
        process.execPath,
        [
          '--import',
          'tsx',
          'scripts/test-e2e.mjs',
          '--smoke',
          '--list',
          ...(process.platform === 'win32' ? ['--windows'] : [])
        ],
        { cwd: root, env, encoding: 'utf8', timeout: 30_000 }
      );
      assert.match(output, /Total: 1 test in 1 file/);
      assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse), [
        resolve(root, 'scripts/test-e2e.mjs')
      ]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }
);

test('smoke Terminal checks decoded output across frames, not input echo or error messages', () => {
  const output = execFileSync(
    process.execPath,
    [
      '--import',
      'tsx',
      '--input-type=module',
      '-e',
      `
    import assert from 'node:assert/strict';
    import { terminalOutput } from './test/e2e/support/release-smoke-fixture.ts';
    import { encodeTerminalMessage } from './packages/protocol/src/byte-frame.ts';
    // Output and input frames carry raw bytes as the payload; other types must not.
    const frame = (type, data) =>
      encodeTerminalMessage(
        type === 'output' || type === 'input'
          ? {type, data: Buffer.from(data, 'utf8')}
          : {type}
      );
    const frames = [frame('attach', 'RELEASE_TERMINAL_OK'), frame('error', 'RELEASE_TERMINAL_OK'),
      frame('output', 'PS> echo RELEASE_TERMINAL_OK\\r\\n')];
    const resultLine = /(?:^|[\\r\\n])RELEASE_TERMINAL_OK[ \\t]*[\\r\\n]/u;
    assert.doesNotMatch(terminalOutput(frames), resultLine);
    frames.push(frame('output', '\\x1b[32mRELEASE_TER'), frame('output', 'MINAL_OK\\x1b[0m\\r\\n'));
    assert.match(terminalOutput(frames), resultLine);
    assert.match(terminalOutput([frame('output', 'prompt> echo RELEASE_TERMINAL_OK  \\rRELEASE_TERMINAL_OK \\n')]), resultLine);
    // Frames without an output payload must not contribute to the transcript.
    assert.equal(terminalOutput([frame('exit')]), '');
    console.log('Terminal output verified');
  `
    ],
    { cwd: resolve(import.meta.dirname, '../..'), encoding: 'utf8', timeout: 30_000 }
  );
  assert.match(output, /Terminal output verified/);
});
