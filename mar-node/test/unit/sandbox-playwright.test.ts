import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { chromium } from 'playwright';
import { BubblewrapSandboxExecutor } from '@myagentroam/agent/sandbox/linux';
import { it, expect, vi } from 'vitest';
import { sandboxPlaywright } from '../../src/browser/sandbox-playwright.js';
import { commandVersions, sandboxCommands } from '../../src/bundled-commands.js';
import { conversationSandboxProfile } from '../../src/hosting/conversation-sandbox-profile.js';

it('keeps the pinned Playwright version and runtime subpaths in Chat', () => {
  const require = createRequire(import.meta.url);
  const upstream = require('playwright/package.json');
  const sandbox = require('../../scripts/browser-bin/sandbox/package.json');
  expect(sandbox.version).toBe(upstream.version);
  const runtime = Object.keys(upstream.exports).filter((key) => !key.startsWith('./types/'));
  expect(Object.keys(sandbox.exports).sort()).toEqual(runtime.sort());
});

it('selects exactly one hosted browser entry without touching template skills', () => {
  const shared = sandboxCommands(undefined, 'shared');
  const none = sandboxCommands(undefined, 'none');
  expect(commandVersions(shared.commands)).not.toHaveProperty('playwright-cli');
  expect(commandVersions(none.commands)).not.toHaveProperty('playwright-cli');
  expect(none.mounts).toEqual([]);
  expect(none.environment).toEqual({});
  if (sandboxPlaywright()) {
    expect(shared.mounts.length).toBeGreaterThan(0);
    expect(commandVersions(sandboxCommands(undefined, 'cli').commands)).toHaveProperty(
      'playwright-cli'
    );
  }
});

it('omits the optional command if the browser is absent', () => {
  const path = vi
    .spyOn(chromium, 'executablePath')
    .mockReturnValue('/missing/chrome-linux64/chrome');
  try {
    const bundled = sandboxCommands();
    expect(commandVersions(bundled.commands)).not.toHaveProperty('playwright-cli');
    expect(bundled.mounts).toEqual([]);
    expect(bundled.environment).toEqual({});
  } finally {
    path.mockRestore();
  }
});

it.runIf(process.platform === 'linux')(
  'reuses the package mount for a package-local Chromium cache',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'mar-pw-package-'));
    const playwright = join(root, 'node_modules/playwright');
    const core = join(playwright, 'node_modules/playwright-core');
    const chrome = join(core, '.local-browsers/chromium-1255/chrome-linux64/chrome');
    const path = vi.spyOn(chromium, 'executablePath').mockReturnValue(chrome);
    try {
      await mkdir(dirname(chrome), { recursive: true });
      await writeFile(join(playwright, 'package.json'), '{}');
      await writeFile(join(playwright, 'cli.js'), '');
      await writeFile(join(core, 'package.json'), '{}');
      await writeFile(chrome, '#!/bin/sh\n', { mode: 0o755 });
      await chmod(chrome, 0o644);
      expect(sandboxPlaywright(undefined, join(root, 'main.js'), false)).toBeUndefined();
      await chmod(chrome, 0o755);
      const bundle = sandboxPlaywright(undefined, join(root, 'main.js'));
      expect(bundle?.mounts.filter(({ source }) => source.startsWith(root))).toEqual([
        { source: playwright, destination: '/node_modules/.mar-playwright' }
      ]);
      expect(bundle?.environment.PLAYWRIGHT_BROWSERS_PATH).toBe(
        '/node_modules/.mar-playwright/node_modules/playwright-core/.local-browsers'
      );
    } finally {
      path.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  }
);

it.runIf(
  process.platform === 'linux' &&
    existsSync('/usr/bin/bwrap') &&
    existsSync(chromium.executablePath())
)(
  'runs the bundled Playwright CLI and JS in one offline sandbox command',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'mar-pw-sandbox-'));
    try {
      const workspaceDirectory = join(root, 'workspace');
      const scratchDirectory = join(root, 'scratch');
      const sandboxHomeDirectory = join(root, 'sandbox-home');
      const filesDirectory = join(root, 'files');
      const temporaryDirectory = join(root, 'tmp');
      await Promise.all(
        [
          join(workspaceDirectory, 'scratch'),
          join(workspaceDirectory, 'files'),
          scratchDirectory,
          sandboxHomeDirectory,
          filesDirectory,
          temporaryDirectory
        ].map((path) => mkdir(path, { recursive: true }))
      );
      const pw = sandboxCommands();
      expect(commandVersions(pw.commands)).toHaveProperty('playwright-cli', 'bundled');
      const profile = conversationSandboxProfile({
        workspaceDirectory,
        scratchDirectory,
        sandboxHomeDirectory,
        filesDirectory,
        temporaryDirectory,
        networkMode: 'NONE',
        bundled: pw
      });
      const executor = new BubblewrapSandboxExecutor({ profile });
      const child = await executor.spawn({
        command: `
      set -e
      test -z "$MAR_PLAYWRIGHT_CLI_ROOT"
      test -r /node_modules/playwright/index.js
      test ! -w /node_modules/playwright/index.js
      test ! -e /node_modules/@myagentroam
      test ! -e /node_modules/playwright/shared-resource.mjs
      test ! -w /node_modules/.mar-playwright/cli.js
      node --input-type=commonjs <<'JS'
        const { chromium } = require('playwright');
        (async () => {
          const browser = await chromium.launch();
          try {
            const page = await browser.newPage();
            await page.setContent('<title>Headless</title>');
            require('node:assert/strict').equal(await page.title(), 'Headless');
          } finally { await browser.close(); }
        })();
JS
      node --input-type=module <<'JS'
        import assert from 'node:assert/strict';
        import { createRequire } from 'node:module';
        import pw, { chromium, firefox, webkit } from 'playwright';
        const require = createRequire(import.meta.url);
        assert.equal(pw.chromium, chromium);
        assert.equal(require('playwright').chromium, chromium);
        const upstream = require('/node_modules/.mar-playwright');
        assert.deepEqual(Object.keys(pw), Object.keys(upstream));
        assert.notEqual(chromium, upstream.chromium);
        assert.equal(firefox, upstream.firefox);
        assert.equal(webkit, upstream.webkit);
        assert.equal((await import('playwright/test')).test, require('playwright/test').test);
        const manifest = require('/node_modules/.mar-playwright/package.json');
        for (const [key, path] of Object.entries(manifest.exports)) {
          if (!key.startsWith('./lib/')) continue;
          const entry = 'playwright' + key.slice(1);
          const original = require('/node_modules/.mar-playwright/' + path);
          assert.equal(require(entry), original);
          assert.equal((await import(entry)).default, original);
        }
        const context = await chromium.launchPersistentContext('/tmp/pw-profile', Object.freeze({ headless: true }));
        await context.close();
        await (await chromium.launch({ channel: 'chromium' })).close();
        await assert.rejects(chromium.launch({ channel: 'unknown-browser' }), /unknown-browser/);
        await assert.rejects(chromium.launch({ executablePath: '/missing/chrome' }), /missing.*chrome/);
        const explicit = Object.freeze({ executablePath: chromium.executablePath() });
        upstream.chromium.launch = options => options;
        upstream.chromium.launchPersistentContext = (_, options) => options;
        assert.equal(chromium.launch(explicit), explicit);
        assert.equal(chromium.launchPersistentContext('', explicit), explicit);
        assert.deepEqual(chromium.launchPersistentContext(''), { channel: 'chromium' });
JS
      mkdir -p scratch/node_modules/playwright
      echo 'module.exports = "local"' > scratch/node_modules/playwright/index.js
      (cd scratch && node --input-type=module -e 'import pw from "playwright"; if (pw !== "local") process.exit(1)')
      playwright-cli --version
      echo '<button onclick="document.title=this.textContent">SandboxOK</button>' > scratch/index.html
      playwright-cli open file:///workspace/scratch/index.html
      playwright-cli resize 390 844
      playwright-cli eval '(document.querySelector("button").click(), document.title)'
      playwright-cli screenshot --filename=/workspace/scratch/page.png
      playwright-cli close
    `,
        cwd: workspaceDirectory,
        environment: pw.environment,
        environmentKeys: Object.keys(pw.environment),
        shell: '/bin/bash',
        shellLogin: true,
        detached: true
      });
      let output = '';
      for (const stream of [child.stdout, child.stderr])
        stream.on('data', (data) => (output += data));
      child.stdin.end();
      const code = await new Promise((resolve) => child.once('close', resolve));
      expect(code, output).toBe(0);
      expect(output).toContain('SandboxOK');
      expect((await readFile(join(scratchDirectory, 'page.png'))).subarray(1, 4).toString()).toBe(
        'PNG'
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  30000
);
