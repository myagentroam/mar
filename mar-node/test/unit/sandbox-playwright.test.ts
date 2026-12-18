import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { chromium } from 'playwright';
import { BubblewrapSandboxExecutor } from '@myagentroam/agent/sandbox/linux';
import { it, expect, vi } from 'vitest';
import { sandboxPlaywright } from '../../src/browser/sandbox-playwright.js';
import { commandVersions, sandboxCommands } from '../../src/bundled-commands.js';
import { conversationSandboxProfile } from '../../src/hosting/conversation-sandbox-profile.js';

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
      const bundle = sandboxPlaywright(undefined, join(root, 'main.js'));
      expect(bundle?.mounts.filter(({ source }) => source.startsWith(root))).toEqual([
        { source: playwright, destination: '/node_modules/playwright' }
      ]);
      expect(bundle?.environment.PLAYWRIGHT_BROWSERS_PATH).toBe(
        '/node_modules/playwright/node_modules/playwright-core/.local-browsers'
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
      const workDirectory = join(root, 'work');
      const filesDirectory = join(root, 'files');
      const temporaryDirectory = join(root, 'tmp');
      await Promise.all(
        [
          join(workspaceDirectory, 'work'),
          join(workspaceDirectory, 'files'),
          workDirectory,
          filesDirectory,
          temporaryDirectory
        ].map((path) => mkdir(path, { recursive: true }))
      );
      const pw = sandboxCommands();
      expect(commandVersions(pw.commands)).toHaveProperty('playwright-cli', 'bundled');
      const profile = conversationSandboxProfile({
        workspaceDirectory,
        workDirectory,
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
      test ! -w /node_modules/playwright/cli.js
      test ! -e /node_modules/@myagentroam
      test ! -e /node_modules/.mar-playwright/shared-resource.mjs
      node -e '
        const { chromium } = require("playwright");
        chromium.launch({channel: "chromium"}).then(b => b.close());
      '
      playwright-cli --version
      echo '<button onclick="document.title=this.textContent">SandboxOK</button>' > work/index.html
      playwright-cli open file:///workspace/work/index.html
      playwright-cli resize 390 844
      playwright-cli eval '(document.querySelector("button").click(), document.title)'
      playwright-cli screenshot --filename=/workspace/work/page.png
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
      expect((await readFile(join(workDirectory, 'page.png'))).subarray(1, 4).toString()).toBe(
        'PNG'
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  30000
);
