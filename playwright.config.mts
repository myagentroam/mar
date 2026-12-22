import { defineConfig } from '@playwright/test';
import { resolve } from 'node:path';
import { fixtureBrowserProjects, integrationTestFiles } from './scripts/test-e2e-policy.mjs';
import { resolvePlaywrightTestDatabase } from './test/e2e/support/playwright-test-database.js';
import { initializePlaywrightTestLicense } from './test/e2e/support/playwright-test-license.js';

const mode = process.env.MAR_E2E_MODE ?? 'full';
const listing = process.env.MAR_E2E_LIST === '1';

// Playwright forks workers with the runner's execArgv. Once V8 has applied the
// old-space cap, remove it before a worker forks any application processes.
const workerHeapFlag = '--max-old-space-size=2048';
if (!listing) {
  if (process.env.TEST_WORKER_INDEX === undefined) process.execArgv.push(workerHeapFlag);
  else if (process.execArgv.at(-1) === workerHeapFlag) process.execArgv.pop();
}

const smoke = mode === 'smoke';
const artifactRegression = mode === 'artifact-regression';
const compiledArtifacts = smoke || artifactRegression;
const integration = mode === 'integration';
const fixtures = mode === 'fixtures';
const browserProjects = fixtures ? fixtureBrowserProjects : (['chromium', 'firefox'] as const);
const testRunId = (process.env.MAR_TEST_RUN_ID ?? String(process.pid)).replace(
  /[^a-zA-Z0-9_-]/gu,
  '_'
);
process.env.MAR_TEST_RUN_ID = testRunId;
const testLicense = listing || fixtures ? undefined : initializePlaywrightTestLicense(testRunId);
if (testLicense) {
  process.env.MAR_TEST_LICENSE_KEY_PATH = testLicense.keyPath;
  process.env.MAR_TEST_LICENSE_PUBLIC_KEY = testLicense.publicKey;
}
const testDatabase =
  listing || integration || fixtures ? undefined : resolvePlaywrightTestDatabase(testRunId);
const productionPackageRoot = compiledArtifacts
  ? undefined
  : process.env.MAR_E2E_PRODUCTION_PACKAGE?.trim();
const prebuiltWeb =
  mode === 'full' &&
  process.env.MAR_E2E_PREBUILT_WEB === '1' &&
  productionPackageRoot === undefined;
const singleServer = compiledArtifacts || prebuiltWeb || productionPackageRoot !== undefined;
const portOffset = [...testRunId].reduce(
  (value, character) => (value * 31 + character.charCodeAt(0)) % 800,
  0
);
const webPort = process.env.MAR_E2E_WEB_PORT ?? String(5600 + portOffset * 2);
const serverPort = singleServer
  ? webPort
  : (process.env.MAR_E2E_SERVER_PORT ?? String(Number(webPort) + 1));
if (singleServer) process.env.MAR_E2E_SERVER_PORT = serverPort;
const origin = `http://127.0.0.1:${webPort}`;
const licenseHostPath = `test/runs/playwright-license-host-${testRunId}.txt`;
const serverCommand = 'node --import tsx test/e2e/support/playwright-server.ts';

export default defineConfig({
  testDir: './test/e2e',
  ...(!listing && prebuiltWeb ? { metadata: { marWebSource: 'server-build' } } : {}),
  forbidOnly: compiledArtifacts,
  ...(compiledArtifacts ? { workers: 1, retries: 0, timeout: 90_000 } : {}),
  ...(artifactRegression && process.platform === 'win32' ? { grepInvert: /@linux\b/u } : {}),
  outputDir: `./test/runs/playwright-${testRunId}`,
  reporter: [
    ['line'],
    ['json', { outputFile: `./test/runs/playwright-results-${testRunId}.json` }]
  ],
  use: { ...(!fixtures ? { baseURL: `http://127.0.0.1:${webPort}` } : {}), locale: 'zh-CN' },
  projects: compiledArtifacts
    ? [
        {
          name: 'chromium',
          testMatch: smoke ? '**/release-smoke.spec.ts' : '**/release-artifact-regression.spec.ts',
          use: { browserName: 'chromium' }
        }
      ]
    : [
        {
          name: 'integration',
          testMatch: integrationTestFiles.map((file) => `**/${file}`),
          use: { browserName: 'chromium' }
        },
        ...(!integration
          ? browserProjects.map((browserName) => ({
              name: browserName,
              testIgnore: [
                ...integrationTestFiles.map((file) => `**/${file}`),
                '**/release-smoke.spec.ts',
                '**/release-artifact-regression.spec.ts'
              ],
              use: {
                browserName,
                ...(browserName === 'firefox'
                  ? {
                      launchOptions: {
                        // Exercise the real clipboard without Chromium-only permission names.
                        firefoxUserPrefs: { 'dom.events.testing.asyncClipboard': true }
                      }
                    }
                  : {})
              }
            }))
          : [])
      ],
  webServer:
    listing || integration || fixtures
      ? []
      : singleServer
        ? [
            {
              command: compiledArtifacts ? 'node mar-server/dist/main.js' : serverCommand,
              timeout: 180_000,
              env: {
                MAR_TEST_RUN_ID: testRunId,
                MAR_LICENSE_HOST_PATH: licenseHostPath,
                MAR_LICENSE_PUBLIC_KEY: testLicense!.publicKey,
                MAR_DATABASE_URL: testDatabase!.databaseUrl,
                MAR_SECURE_COOKIES: 'false',
                MAR_DATA_DIR: `test/runs/playwright-server-${testRunId}`,
                MAR_PUBLIC_ORIGIN: origin,
                MAR_SERVER_HOST: '127.0.0.1',
                MAR_SERVER_PORT: serverPort,
                MAR_WEB_ROOT: resolve(productionPackageRoot ?? 'mar-server', 'web')
              },
              url: `http://127.0.0.1:${serverPort}/health`,
              reuseExistingServer: false
            }
          ]
        : [
            {
              command: serverCommand,
              timeout: 180_000,
              env: {
                MAR_TEST_RUN_ID: testRunId,
                MAR_LICENSE_HOST_PATH: licenseHostPath,
                MAR_LICENSE_PUBLIC_KEY: testLicense!.publicKey,
                MAR_DATABASE_URL: testDatabase!.databaseUrl,
                MAR_SECURE_COOKIES: 'false',
                MAR_DATA_DIR: `test/runs/playwright-server-${testRunId}`,
                MAR_PUBLIC_ORIGIN: origin,
                MAR_SERVER_PORT: serverPort
              },
              url: `http://127.0.0.1:${serverPort}/health`,
              reuseExistingServer: false
            },
            {
              command: `pnpm --filter @myagentroam/web-console dev --host 127.0.0.1 --port ${webPort} --strictPort`,
              timeout: 180_000,
              env: {
                MAR_TEST_RUN_ID: testRunId,
                MAR_DEV_WEB_EXTERNAL_ORIGIN: origin,
                MAR_WEB_CONSOLE_SERVER_URL: `http://127.0.0.1:${serverPort}`
              },
              url: `http://127.0.0.1:${webPort}`,
              reuseExistingServer: false
            }
          ]
});
